/**
 * The registry snapshot and the surface matrix (`CAP-14`, `CAP-15`) wired to
 * `classifyRegistryDelta`, `auditRegistryDelta` and `checkAttestations`, over
 * the reference registry
 * (`packages/capability/src/examples/invoice-approval/app.ts`), built over
 * in-memory stand-ins for its ports, which serialization never calls; adopters
 * use `templates/capability-snapshot.test.ts`. The runtime is imported by
 * relative path: the pack must not depend on `@yourfriendaaron/capability`.
 * The delta gate and the compatibility level read the merge base's snapshot
 * as their previous side. This file proves the wiring;
 * `registry-delta.test.ts` covers each kind, and `base-snapshot.test.ts` the
 * gate over a branch whose snapshot was regenerated.
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  auditBaseRegistryDelta,
  auditRegistryDelta,
  checkAttestations,
  checkCompatibilityLevel,
  classifyRegistryDelta,
  compareSnapshot,
  stableStringify,
} from "../src/index.js";
import { createInvoiceApproval } from "../../capability/src/examples/invoice-approval/app.js";
import type { InvoiceFileRows } from "../../capability/src/examples/invoice-approval/persistence.js";
import { createFakeObjectStore } from "../../capability/src/testing.js";
import { Registry } from "../../capability/src/registry.js";
import { OVERDUE, defineMetricsCapabilities } from "../../capability/src/examples/metrics/capability.js";
import { createInboxAssistant } from "../../capability/src/examples/inbox-assistant/capability.js";
import type { AssistantModelPort } from "../../capability/src/examples/inbox-assistant/model.js";

const { registry: approvalRegistry } = createInvoiceApproval({
  store: createFakeObjectStore(),
  files: {} as InvoiceFileRows,
  logger: { internal: () => undefined },
});

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SNAPSHOT = new URL("./capability-snapshot.json", import.meta.url);
/** The approval markers beside the snapshot; absent while nothing has needed one. */
const APPROVALS = new URL("./capability-approvals.json", import.meta.url);
const committed = readFileSync(SNAPSHOT, "utf8");
/** The merge base's snapshot against the committed one: the delta gate's verdict, and the base it read. */
const gate = auditBaseRegistryDelta({
  root: ROOT,
  path: relative(ROOT, fileURLToPath(SNAPSHOT)),
  markers: relative(ROOT, fileURLToPath(APPROVALS)),
  base: process.env["SNAPSHOT_BASE"],
  ci: process.env["CI"],
});
/** The merge base's copy, the previous side of both base comparisons. */
const base = gate.base;
/** Nothing to compare and nothing owed: the gate passed without a base. */
const skipBase = base === undefined && gate.ok;
/** The same bytes, parsed: `classifyRegistryDelta` reads values, not JSON text. */
const committedEntries = JSON.parse(committed) as Record<string, unknown>[];

/** The live serialization, read inside each test: a module-scope read could precede registry filling. */
function live(): ReturnType<typeof approvalRegistry.serialize> {
  return approvalRegistry.serialize();
}

const MATRIX = new URL("./surface-matrix.json", import.meta.url);
const committedMatrix = readFileSync(MATRIX, "utf8");

/** The capability the mutation controls move; the others stay as committed. */
const MUTATED = "approve_invoice";

/** The committed entries with one field of `MUTATED` moved, for the mutation controls. */
function mutated(overrides: Record<string, unknown>): Record<string, unknown>[] {
  return committedEntries.map((entry) =>
    entry["name"] === MUTATED ? { ...entry, ...overrides } : entry,
  );
}

/** The committed entries with the input schema of `MUTATED` rebuilt, for the schema control. */
function withInput(
  rebuild: (input: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown>[] {
  return committedEntries.map((entry) =>
    entry["name"] === MUTATED
      ? { ...entry, input: rebuild(structuredClone(entry["input"] as Record<string, unknown>)) }
      : entry,
  );
}

/** The kinds a delta produces, sorted, so an assertion reads as a set. */
function kindsOf(previous: unknown, current: unknown): string[] {
  return classifyRegistryDelta(previous, current)
    .map((finding) => finding.kind)
    .sort();
}

// An empty serialization would make every comparison below pass vacuously.
if (live().length === 0) {
  throw new Error("expected the invoice-approval reference registry to serialize a capability");
}

describe("the committed reference snapshot is the live registry", () => {
  it("holds a capability, so the comparisons below are not empty-file artefacts", () => {
    expect(live().length).toBeGreaterThan(0);
    expect(live().map((entry) => entry.name)).toContain("approve_invoice");
  });

  it("matches, so nothing has moved since it was written", () => {
    const diff = compareSnapshot(live(), committed);
    expect(diff.matches, diff.message).toBe(true);
  });

  it("is byte-identical to what stableStringify renders, so regeneration is mechanical", () => {
    expect(stableStringify(live())).toBe(committed);
  });

  it("carries only the three service identities' visibility opt-outs, each attested, which is why the attestation pass below is quiet", () => {
    // Quiet because each opt-out carries a re-attest date not yet passed; the mutation controls below arm it.
    const entries = JSON.parse(committed) as Record<string, unknown>[];
    const optOuts = entries.flatMap((entry) =>
      ["rate_limit", "visibility"]
        .filter((field) => {
          const value = entry[field];
          return typeof value === "object" && value !== null && (value as { none?: unknown }).none === true;
        })
        .map((field) => `${String(entry["name"])}.${field}`),
    );
    expect(optOuts).toEqual([
      "prune_invoice_files.visibility",
      "record_invoice_file_scan.visibility",
      "resend_invoice_file_scans.visibility",
    ]);
  });
});

describe("a metric's snapshot row carries its meaning (CAP-14, CAP-06)", () => {
  it("holds definition, owner, version, unit and dimensions on a metric's row, and nothing new on another's", () => {
    const registry = new Registry();
    defineMetricsCapabilities(registry, async () => {
      throw new Error("serialization never counts");
    });
    const row = registry.serialize().find((entry) => entry.name === "count_overdue_invoices");
    expect(row?.metric).toEqual({
      definition: OVERDUE.definition,
      owner: "Finance operations",
      version: 1,
      unit: "invoices",
      dimensions: ["region"],
    });
    // No row of the reference registry, which holds no metric, carries the key, so its committed snapshot stands.
    expect(live().filter((entry) => "metric" in entry)).toEqual([]);
  });

  it("is the row the metric version gate reads: a moved definition at the same version is refused", () => {
    const registry = new Registry();
    defineMetricsCapabilities(registry, async () => {
      throw new Error("serialization never counts");
    });
    const before = registry.serialize();
    const after = before.map((entry) =>
      entry.metric === undefined ? entry : { ...entry, metric: { ...entry.metric, definition: "Every invoice past due." } },
    );
    const verdict = auditRegistryDelta({ previous: before, current: after });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => [finding.capability, finding.kind, finding.path])).toEqual([
      ["count_overdue_invoices", "metric_meaning_moved", "definition"],
    ]);
  });
});

describe("the committed surface matrix is the live registry's", () => {
  type Row = Record<string, { offered: boolean; fact: string } | string>;

  it("is byte-identical to what stableStringify renders of surfaceMatrix()", () => {
    expect(stableStringify(approvalRegistry.surfaceMatrix())).toBe(committedMatrix);
  });

  it("has a row for every capability in the snapshot", () => {
    const rows = JSON.parse(committedMatrix) as Row[];
    expect(rows.map((row) => row["capability"])).toEqual(committedEntries.map((entry) => entry["name"]));
  });

  it("names the fact that keeps the inference capability off the host surface", () => {
    // A matrix of nothing but `default` would prove no derivation ran (`CAP-15`, `MCP-15`).
    const rows = JSON.parse(committedMatrix) as Row[];
    const row = rows.find((candidate) => candidate["capability"] === "request_invoice_summary");
    expect(row?.["mcp"]).toEqual({ offered: false, fact: "inference" });
    expect(row?.["rest"]).toEqual({ offered: true, fact: "rest_binding" });
  });

  it("does not match a matrix with a moved fact, so the comparison above is not vacuous", () => {
    const moved = (JSON.parse(committedMatrix) as Row[]).map((row) =>
      row["capability"] === "request_invoice_summary"
        ? { ...row, mcp: { offered: false, fact: "learning" } }
        : row,
    );
    expect(stableStringify(moved)).not.toBe(committedMatrix);
    expect(stableStringify(approvalRegistry.surfaceMatrix())).not.toBe(stableStringify(moved));
  });
});

describe("the classifier is wired to the committed snapshot", () => {
  it("finds no delta between the committed snapshot and the live registry", () => {
    expect(classifyRegistryDelta(committedEntries, live())).toEqual([]);
  });

  it("names a widened scope, the change CAP-14 exists for", () => {
    expect(kindsOf(committedEntries, mutated({ required_scope: "billing:*" }))).toEqual([
      "scope_widened",
    ]);
  });

  it("names a surface added to the committed capability", () => {
    // The committed entry has all five surfaces, so the base drops `job`.
    const withoutJob = mutated({ surfaces: ["cli", "mcp", "rest", "ui"] });
    expect(kindsOf(withoutJob, committedEntries)).toEqual(["surface_added"]);
  });

  it("names a notification kind added to notifies", () => {
    expect(kindsOf(committedEntries, mutated({ notifies: ["billing.invoice_awaits_approval"] }))).toEqual([
      "notification_kind_added",
    ]);
  });

  it("names a data class that moved down the ladder", () => {
    expect(kindsOf(committedEntries, mutated({ data_class: "internal" }))).toEqual([
      "data_class_lowered",
    ]);
  });

  it("names a capability that stopped writing an audit row", () => {
    expect(kindsOf(committedEntries, mutated({ audit: "none" }))).toEqual(["audit_disabled"]);
  });

  it("names a rate limit replaced by an opt-out", () => {
    // A limit appearing is not a loosening, so the base declares one and the head changes it.
    const limited = mutated({ rate_limit: { per_principal: "10/minute" } });
    const optedOut = mutated({ rate_limit: { none: true, reason: "bounded upstream" } });
    expect(kindsOf(limited, optedOut)).toEqual(["rate_limit_loosened"]);
  });

  it("names a visibility relation list that grew", () => {
    const before = mutated({
      visibility: { resource: "billing.invoice", relation: ["reader"] },
    });
    const after = mutated({
      visibility: { resource: "billing.invoice", relation: ["editor", "reader"] },
    });
    expect(kindsOf(before, after)).toEqual(["visibility_widened"]);
  });

  it("names an input schema that stopped requiring a field", () => {
    const loosened = withInput((input) => ({
      ...input,
      required: (input["required"] as string[]).filter((name) => name !== "expected_version"),
    }));
    expect(kindsOf(committedEntries, loosened)).toEqual(["validation_loosened"]);
  });

  it("names a read capability that became a write one", () => {
    expect(kindsOf(mutated({ side_effects: ["read"] }), committedEntries)).toEqual([
      "write_flag_added",
    ]);
  });

  it("names a dropped destructive flag and a dropped external flag", () => {
    expect(kindsOf(mutated({ side_effects: ["destructive", "write"] }), committedEntries)).toEqual([
      "destructive_flag_dropped",
    ]);
    expect(kindsOf(mutated({ side_effects: ["external", "write"] }), committedEntries)).toEqual([
      "external_flag_dropped",
    ]);
  });

  it("names the inference flag dropped from the capability it kept off the host surface", () => {
    const dropped = committedEntries.map((entry) =>
      entry["name"] === "request_invoice_summary" ? { ...entry, side_effects: ["write"] } : entry,
    );
    expect(kindsOf(committedEntries, dropped)).toEqual(["inference_flag_dropped"]);
  });
});

const BASE = base === undefined ? "no base snapshot" : "the base snapshot";
if (skipBase) {
  console.warn(`capability-snapshot: skipping both base comparisons. ${gate.report}`);
}

describe("the compatibility level is wired to the merge base (API-15a)", () => {
  it.skipIf(skipBase)(`passes the live registry against ${BASE}`, () => {
    expect(base, gate.report).toBeDefined();
    const verdict = checkCompatibilityLevel({ previous: base?.entries ?? [], current: live() });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.currentLevel).toBe(1);
  });

  it.skipIf(base === undefined)("refuses a field removed and the snapshot regenerated at the base's level", () => {
    const previous = base?.entries ?? [];
    const target = previous.find((entry) => entry["name"] === "approve_invoice");
    const input = structuredClone(target?.["input"]) as Record<string, unknown>;
    const properties = { ...(input["properties"] as Record<string, unknown>) };
    delete properties["invoice_id"];
    const current = previous.map((entry) =>
      entry["name"] === "approve_invoice" ? { ...entry, input: { ...input, properties } } : entry,
    );
    // The regenerated copy carries the removal and nothing else; only the base can see it.
    expect(classifyRegistryDelta(previous, current)).toEqual([]);
    const verdict = checkCompatibilityLevel({ previous, current });
    expect(verdict.ok).toBe(false);
    expect(verdict.breaking.map((delta) => delta.kind)).toContain("input_field_removed");
    expect(verdict.report).toContain("input.invoice_id");
  });

  it("reads a live registry's union schemas as its committed copy does, so an unchanged registry passes", () => {
    // The inbox assistant's inputs hold `anyOf` unions; the snapshot's rows are key-sorted and the live ones are not.
    const { registry: inbox } = createInboxAssistant({ model: {} as AssistantModelPort });
    const rows = inbox.serialize();
    const unions = rows.filter((row) => JSON.stringify(row.input).includes('"anyOf"'));
    expect(unions.length).toBeGreaterThan(0);
    const snapshot = JSON.parse(stableStringify(rows)) as unknown;
    for (const [previous, current] of [[snapshot, rows], [rows, snapshot], [rows, rows]] as const) {
      const verdict = checkCompatibilityLevel({ previous, current });
      expect(verdict.ok, verdict.report).toBe(true);
    }
    expect(classifyRegistryDelta(snapshot, rows)).toEqual([]);
  });

  it("refuses a breaking delta at the unchanged level, and passes once the level rises", () => {
    const removed = committedEntries.filter((entry) => entry["name"] !== "approve_invoice");
    const refused = checkCompatibilityLevel({ previous: committedEntries, current: removed });
    expect(refused.ok).toBe(false);
    expect(refused.report).toContain("approve_invoice");
    const raised = removed.map((entry) => ({ ...entry, compat_level: 2 }));
    const passed = checkCompatibilityLevel({ previous: committedEntries, current: raised });
    expect(passed.ok, passed.report).toBe(true);
  });
});

describe("the delta gate is wired to the merge base (CAP-14)", () => {
  // A regenerated snapshot moves with the registry; only the base shows what loosened.
  it.skipIf(skipBase)(`holds every loosening since ${BASE} to a marker this change adds`, () => {
    expect(gate.ok, gate.report).toBe(true);
  });

  it("refuses a widened scope that carries no approval marker", () => {
    const verdict = auditRegistryDelta({
      previous: committed,
      current: stableStringify(mutated({ required_scope: "billing:*" })),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => finding.kind)).toContain("scope_widened");
    // The report names the field and the marker that would approve it (CAP-14).
    expect(verdict.report).toContain("required_scope");
    expect(verdict.report).toContain("approved_on");
  });
});

describe("the attestation check is wired to the committed snapshot", () => {
  it("finds no unattested opt-out in the committed snapshot", () => {
    const verdict = checkAttestations(committed);
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("would catch an opt-out with no re-attest date, so the pass above is not vacuous", () => {
    const unattested = mutated({ rate_limit: { none: true, reason: "bounded upstream" } });
    const verdict = checkAttestations(stableStringify(unattested));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind)).toContain("missing");
  });

  it("would catch an expired re-attest date", () => {
    const expired = mutated({
      rate_limit: { none: true, reason: "bounded upstream", reattest_by: "2000-01-01" },
    });
    const verdict = checkAttestations(stableStringify(expired), { today: "2026-09-23" });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind)).toContain("expired");
  });
});
