/**
 * `checkDerivedSources` (check A), `checkErasurePaths` (check B) and
 * `checkTranscriptErasure` (check C) over the snapshot `serialize()` writes
 * for a throwaway `learn` domain: a source type (firms), a learned note, a
 * generated letter (`defineGeneratedDocuments`, named by no learning write),
 * the domain's derived erasure, which removes transcript rows, an agent
 * definition reading firms, and the firm's erasure path, which the registry
 * chains the erasure to. The snapshot as serialized passes all three. The
 * same snapshot with the source's erasure path removed fails A, with its
 * chain dropped fails B, and with the erasure's transcript store unwired
 * fails C, each citing `DATA-20`. Hand-written fixtures fail A on a
 * generated-document type no erasure walks, B on a path whose chain holds one
 * of two domains' erasures reaching its type, B on a destructive capability
 * on a derived type chaining no derived erasure (a registry-built one chains
 * it), and C on an app with agents and no transcript erasure. A registry
 * holding no agent definition and no generated document writes no lineage
 * and passes all three whatever its learning writes; one with generated
 * documents alone is held for their types. The repository's committed
 * snapshot passes all three.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkDerivedSources, checkErasurePaths, checkTranscriptErasure } from "../src/index.js";
import type { DerivedErasureFindingKind } from "../src/index.js";
import { Registry, createMemoryLineageStore, defineDerivedRecord, defineEraseDerived, defineGeneratedDocuments } from "../../capability/src/index.js";
import type { Capability } from "../../capability/src/index.js";
import { captureLogger, createFakeObjectStore } from "../../capability/src/testing.js";
import { expectCites } from "./corpus.js";

const unused = (): never => {
  throw new Error("not used by this suite");
};

const AGENTS = [{ name: "assistant", read_set: { resource_types: ["learn.firm"] } }];

const erasure = {
  concurrency: { none: true, reason: "an erasure removes the record whatever version it holds" },
  reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
} as const;

/** The `learn` domain: firms are read and erased, notes are learned, letters generated. */
function app(options: { transcripts?: boolean; eraseNote?: boolean; agents?: boolean } = {}): Record<string, unknown>[] {
  const registry = new Registry();
  if (options.agents !== false) registry.registerAgentDefinitions(AGENTS);
  const lineage = createMemoryLineageStore();
  defineDerivedRecord(registry, { domain: "learn", resource_type: "learn.note", data_class: "internal", remover: async (ids) => ids.length });
  defineGeneratedDocuments(registry, {
    domain: "learn",
    resource_type: "learn.letter",
    data_class: "internal",
    files: { writeGenerated: unused, erase: unused },
    store: createFakeObjectStore(),
    logger: captureLogger(),
    lineage,
    object_deletion: (key) => ({ provider: "objects", target: "delete_object", idempotency_key: key }),
  });
  defineEraseDerived(registry, {
    domain: "learn",
    required_scope: "learn:derived.erase",
    store: lineage,
    search: { none: true, reason: "the domain searches nothing" },
    transcripts: options.transcripts === false ? { none: true, reason: "unwired for the control" } : { removeDerivedFrom: async () => 0 },
    logger: { internal: () => undefined },
    reattest_by: "2027-10-01",
  });
  const base = {
    title: "Firm",
    summary: "A firm of the test domain.",
    data_class: "internal",
    resource_type: "learn.firm",
    output: z.object({ id: z.string() }),
  } as const;
  registry.define({
    ...base,
    name: "read_firm",
    required_scope: "learn:firm.read",
    side_effects: ["read"],
    surfaces: ["cli"],
    input: z.strictObject({ id: z.string().max(40) }),
    handler: async (input: unknown) => input as { id: string },
  } as unknown as Capability);
  registry.define({
    ...base,
    ...erasure,
    name: "erase_firm",
    required_scope: "learn:firm.erase",
    side_effects: ["destructive"],
    surfaces: ["cli"],
    resource_id_path: "id",
    input: z.strictObject({ id: z.string().max(40) }),
    handler: async (input: unknown) => input as { id: string },
  } as unknown as Capability);
  if (options.eraseNote === true) {
    registry.define({
      ...base,
      ...erasure,
      name: "erase_note",
      resource_type: "learn.note",
      required_scope: "learn:note.erase",
      side_effects: ["destructive"],
      surfaces: ["cli"],
      resource_id_path: "id",
      input: z.strictObject({ id: z.string().max(40) }),
      handler: async (input: unknown) => input as { id: string },
    } as unknown as Capability);
  }
  return JSON.parse(JSON.stringify(registry.serialize())) as Record<string, unknown>[];
}

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/derived-erasure/${name}`, import.meta.url), "utf8")) as T;
const kinds = (findings: readonly { kind: DerivedErasureFindingKind }[]): string[] => findings.map((finding) => finding.kind).sort();
const citesData20 = (findings: readonly { kind: string; message: string }[]): void => {
  for (const finding of findings) expectCites(finding.message, finding.kind, ["DATA-20"]);
};
const without = (rows: Record<string, unknown>[], name: string) => rows.filter((row) => row["name"] !== name);
const changed = (rows: Record<string, unknown>[], name: string, fields: Record<string, unknown>) =>
  rows.map((row) => (row["name"] === name ? { ...row, ...fields } : row));
const everyRow = (rows: Record<string, unknown>[], fields: Record<string, unknown>) => rows.map((row) => ({ ...row, ...fields }));

describe("the test domain's serialized snapshot", () => {
  it("records the firm as the erasure's one source, both derived types, its transcript removal, the agent, and the chain on the path", () => {
    const rows = app();
    expect(rows.find((row) => row["name"] === "erase_derived")?.["derived_erasure"]).toEqual({
      source_types: ["learn.firm"],
      derived_types: ["learn.letter", "learn.note"],
      transcripts: true,
    });
    expect(rows.find((row) => row["name"] === "erase_firm")?.["erases_derived"]).toEqual(["erase_derived"]);
    expect(rows.every((row) => JSON.stringify(row["agent_definitions"]) === JSON.stringify(AGENTS))).toBe(true);
  });

  it("passes all three checks", () => {
    const rows = app();
    expect(checkDerivedSources({ snapshot: rows })).toMatchObject({ ok: true, findings: [] });
    expect(checkErasurePaths({ snapshot: JSON.stringify(rows) })).toMatchObject({ ok: true, findings: [] });
    expect(checkTranscriptErasure({ snapshot: rows })).toMatchObject({ ok: true, findings: [] });
  });
});

describe("a registry that writes no lineage owes the plain erasure path alone (DATA-20, DATA-25)", () => {
  /** A `desk` domain: learning writes and a per-person erasure, no agent definition, no generated document, no derived erasure. */
  function desk(): Record<string, unknown>[] {
    const registry = new Registry();
    defineDerivedRecord(registry, { domain: "desk", resource_type: "desk.voice", data_class: "internal" });
    registry.define({
      ...erasure,
      name: "erase_user_data",
      title: "Erase a person's data",
      summary: "Erase every record of one person.",
      data_class: "internal",
      resource_type: "desk.person",
      required_scope: "desk:person.erase",
      side_effects: ["destructive"],
      surfaces: ["cli"],
      resource_id_path: "sub",
      input: z.strictObject({ sub: z.string().max(40) }),
      output: z.object({ sub: z.string() }),
      handler: async (input: unknown) => input as { sub: string },
    } as unknown as Capability);
    const rows = JSON.parse(JSON.stringify(registry.serialize())) as Record<string, unknown>[];
    return [
      ...rows,
      { name: "learn_voice", resource_type: "desk.voice", side_effects: ["write", "learning"], derived: { resource_type: "desk.voice", data_class: "internal", source_types: ["desk.person"] } },
    ];
  }

  it("passes A, B and C, and the snapshot chains nothing", () => {
    const rows = desk();
    expect(rows.find((row) => row["name"] === "erase_user_data")?.["erases_derived"]).toBeNull();
    for (const verdict of [checkDerivedSources({ snapshot: rows }), checkErasurePaths({ snapshot: rows }), checkTranscriptErasure({ snapshot: rows })]) {
      expect(verdict).toMatchObject({ ok: true, findings: [] });
    }
    expect(checkDerivedSources({ snapshot: rows }).report).toMatch(/writes no lineage and its erasure paths owe the plain hard delete alone/);
  });

  it("is held to the whole machinery once its snapshot shows an agent definition", () => {
    const rows = everyRow(desk(), { agent_definitions: [{ name: "drafter", read_set: { resource_types: ["desk.person"] } }] });
    expect(kinds(checkDerivedSources({ snapshot: rows }).findings)).toEqual(["derived_without_erasure"]);
    expect(kinds(checkTranscriptErasure({ snapshot: rows }).findings)).toEqual(["no_transcript_erasure", "path_without_transcript_erasure"]);
  });
});

describe("check A: every source type has an erasure path, every derived type one derived erasure (DATA-20)", () => {
  it("fails a snapshot whose derived source type has no erasure path", () => {
    const verdict = checkDerivedSources({ snapshot: without(app(), "erase_firm") });
    expect(kinds(verdict.findings)).toEqual(["source_without_erasure_path"]);
    expect(verdict.findings[0]?.message).toMatch(/learn\.firm is a type a derived record may be made from/);
    citesData20(verdict.findings);
  });

  it("fails a generated-document type no derived erasure walks, though no learning write names it and no agent runs", () => {
    const rows = fixture<Record<string, unknown>[]>("generated-document.json");
    const verdict = checkDerivedSources({ snapshot: rows });
    expect(verdict.findings.map((finding) => [finding.kind, finding.subject])).toEqual([["derived_without_erasure", "learn.letter"]]);
    citesData20(verdict.findings);
    // Without the generated document's mark the registry writes no lineage, and owes nothing.
    const unmarked = everyRow(rows, { derived_types: (rows[0]?.["derived_types"] as Record<string, unknown>[]).map(({ generated_document: _mark, ...type }) => type) });
    expect(checkDerivedSources({ snapshot: unmarked }).findings).toEqual([]);
  });

  it("fails a learning write's derived type no derived erasure walks, and one walked twice", () => {
    const rows = [
      ...app(),
      { name: "learn_digest", resource_type: "learn.digest", side_effects: ["write", "learning"], derived: { resource_type: "learn.digest", data_class: "internal", source_types: [] } },
    ];
    expect(kinds(checkDerivedSources({ snapshot: rows }).findings)).toEqual(["derived_without_erasure"]);
    const verdict = checkDerivedSources({ snapshot: fixture("two-domains.json") });
    expect(kinds(verdict.findings)).toEqual(["derived_in_two_erasures", "derived_without_erasure"]);
    citesData20(verdict.findings);
  });
});

describe("check B: every erasure path's chain is every derived erasure reaching its type (DATA-20)", () => {
  it("fails a snapshot whose erasure path does not chain erase_derived", () => {
    const verdict = checkErasurePaths({ snapshot: changed(app(), "erase_firm", { erases_derived: null }) });
    expect(kinds(verdict.findings)).toEqual(["path_without_erase_derived"]);
    expect(verdict.findings[0]?.message).toMatch(/erase_firm erases learn\.firm, a source of derived records, and its erases_derived does not chain erase_derived/);
    citesData20(verdict.findings);
  });

  it("fails a path chaining one of the two domains' erasures whose sources hold its type, and passes it chaining both", () => {
    const rows = fixture<Record<string, unknown>[]>("two-domains.json");
    const verdict = checkErasurePaths({ snapshot: rows });
    expect(verdict.findings.map((finding) => [finding.kind, finding.subject])).toEqual([["path_without_erase_derived", "erase_person"]]);
    expect(verdict.findings[0]?.message).toMatch(/does not chain erase_clinical_derived/);
    citesData20(verdict.findings);
    expect(checkErasurePaths({ snapshot: changed(rows, "erase_person", { erases_derived: ["erase_briefing_derived", "erase_clinical_derived"] }) }).findings).toEqual([]);
  });

  it("fails a destructive capability on a derived type chaining no derived erasure, and passes the registry's, which chains the one walking it", () => {
    const verdict = checkErasurePaths({ snapshot: fixture("destructive-on-derived.json") });
    expect(verdict.findings.map((finding) => [finding.kind, finding.subject])).toEqual([["derived_path_without_erase_derived", "erase_note"]]);
    expect(verdict.findings[0]?.message).toMatch(/erase_note erases learn\.note, a derived type, and chains none of erase_derived/);
    citesData20(verdict.findings);
    const rows = app({ eraseNote: true });
    expect(rows.find((row) => row["name"] === "erase_note")?.["erases_derived"]).toEqual(["erase_derived"]);
    expect(checkErasurePaths({ snapshot: rows })).toMatchObject({ ok: true, findings: [] });
    expect(kinds(checkErasurePaths({ snapshot: changed(rows, "erase_note", { erases_derived: null }) }).findings)).toEqual([
      "derived_path_without_erase_derived",
    ]);
  });

  it("fails a path chaining a capability that is no derived erasure", () => {
    expect(kinds(checkErasurePaths({ snapshot: changed(app(), "erase_firm", { erases_derived: ["erase_derived", "read_firm"] }) }).findings)).toEqual([
      "path_names_no_derived_erasure",
    ]);
  });

  it("fails what is no registry, in every check", () => {
    expect(kinds(checkDerivedSources({ snapshot: "not json" }).findings)).toEqual(["not_a_registry"]);
    expect(kinds(checkErasurePaths({ snapshot: 7 }).findings)).toEqual(["not_a_registry"]);
    expect(kinds(checkTranscriptErasure({ snapshot: 7 }).findings)).toEqual(["not_a_registry"]);
  });
});

describe("check C: an app with agents removes their transcript rows on erasure (DATA-20)", () => {
  it("fails an app with agents whose derived erasure removes no transcript row, and passes one with no agent", () => {
    const verdict = checkTranscriptErasure({ snapshot: app({ transcripts: false }) });
    expect(kinds(verdict.findings)).toEqual(["no_transcript_erasure", "path_without_transcript_erasure"]);
    citesData20(verdict.findings);
    expect(checkTranscriptErasure({ snapshot: app({ transcripts: false, agents: false }) }).findings).toEqual([]);
  });

  it("fails an erasure path on a type an agent reads that chains no transcript erasure", () => {
    const verdict = checkTranscriptErasure({ snapshot: fixture("agents-without-transcript-erasure.json") });
    expect(verdict.findings.map((finding) => [finding.kind, finding.subject])).toEqual([
      ["no_transcript_erasure", "snapshot"],
      ["path_without_transcript_erasure", "erase_firm"],
      ["path_without_transcript_erasure", "erase_contact"],
    ]);
    citesData20(verdict.findings);
  });
});

describe("a domain whose derived types come from generated documents alone (DATA-20, DATA-26)", () => {
  /** A `docs` domain: firms are erased, letters generated from them, and no learning write, agent or derived erasure. */
  function documentsOnly(): Record<string, unknown>[] {
    const registry = new Registry();
    defineGeneratedDocuments(registry, {
      domain: "docs",
      resource_type: "docs.letter",
      data_class: "internal",
      files: { writeGenerated: unused, erase: unused },
      store: createFakeObjectStore(),
      logger: captureLogger(),
      lineage: createMemoryLineageStore(),
      object_deletion: (key) => ({ provider: "objects", target: "delete_object", idempotency_key: key }),
    });
    registry.define({
      ...erasure,
      name: "erase_firm",
      title: "Erase a firm",
      summary: "Erase a firm.",
      data_class: "internal",
      resource_type: "docs.firm",
      required_scope: "docs:firm.erase",
      side_effects: ["destructive"],
      surfaces: ["cli"],
      resource_id_path: "id",
      input: z.strictObject({ id: z.string().max(40) }),
      output: z.object({ id: z.string() }),
      handler: async (input: unknown) => input as { id: string },
    } as unknown as Capability);
    return JSON.parse(JSON.stringify(registry.serialize())) as Record<string, unknown>[];
  }

  it("is in the snapshot: every row lists the registry's derived types, marked as generated documents, with their sources' types", () => {
    const rows = documentsOnly();
    for (const row of rows) {
      expect(row["derived_types"]).toEqual([{ resource_type: "docs.letter", domain: "docs", data_class: "internal", source_types: ["docs.firm"], generated_document: true }]);
    }
    // A registry without one writes no field, so its snapshot reads as before.
    expect(new Registry().serialize()).toEqual([]);
    expect(app().every((row) => Array.isArray(row["derived_types"]))).toBe(true);
  });

  it("fails checks A and B on the snapshot alone", () => {
    const a = checkDerivedSources({ snapshot: documentsOnly() });
    expect(a.findings.map((finding) => [finding.kind, finding.subject])).toEqual([["derived_without_erasure", "docs.letter"]]);
    citesData20(a.findings);
    const b = checkErasurePaths({ snapshot: fixture("documents-only.json") });
    expect(b.findings.map((finding) => [finding.kind, finding.subject])).toEqual([["derived_path_without_erase_derived", "erase_letter"]]);
    expect(b.findings[0]?.message).toMatch(/chains no derived erasure walking it/);
    expect(kinds(checkDerivedSources({ snapshot: fixture("documents-only.json") }).findings)).toEqual(["derived_without_erasure", "source_without_erasure_path"]);
  });
});

describe("the repository's committed snapshot", () => {
  it("passes all three checks", () => {
    const committed = readFileSync(new URL("./capability-snapshot.json", import.meta.url), "utf8");
    expect(checkDerivedSources({ snapshot: committed })).toMatchObject({ ok: true, findings: [] });
    expect(checkErasurePaths({ snapshot: committed })).toMatchObject({ ok: true, findings: [] });
    expect(checkTranscriptErasure({ snapshot: committed })).toMatchObject({ ok: true, findings: [] });
  });
});
