/**
 * TEMPLATE — the committed registry snapshot, its surface matrix and their
 * diff test (`CAP-14`, `CAP-15`; `ADOPTION.md` Week 2+: App #1). Copy to
 * `apps/<app>/test/capability-snapshot.test.ts` and change only the registry
 * import below. Because the registry is data, the app's whole public surface
 * is reviewable as this diff, and the matrix names the fact that puts each
 * capability on or off each surface.
 *
 * Regenerate after the app builds, then run this file:
 *
 *   node templates/registry-snapshot.mjs \
 *     apps/<app>/dist/capabilities/index.js registry \
 *     apps/<app>/capability-snapshot.json apps/<app>/surface-matrix.json
 *   pnpm exec vitest run apps/<app>/test/capability-snapshot.test.ts
 *
 * The matrix path is required for this test: a missing `surface-matrix.json`
 * means the generator ran without its fourth argument.
 *
 * `compareSnapshot` alone is half of `CAP-14`: a regenerated snapshot goes
 * green on a widened scope. `classifyRegistryDelta`, `auditRegistryDelta` and
 * `checkAttestations` classify a loosening and hold it against an approval
 * marker. `checkCompatibilityLevel` reads its previous side from the merge
 * base (`readBaseSnapshot`), so a field removed and the snapshot regenerated
 * is still compared with what callers were built against. The worked version
 * is `packages/conformance/test/capability-snapshot.test.ts`.
 *
 * `checkAttestations` reports `missing` for any `{ none: true, reason }`
 * opt-out, since no descriptor carries `reattest_by` (a `CAP-17`/`CAP-19`
 * amendment and the director's call; `contracts/guides/enforcement.md`). That
 * is a real gap: do not weaken the assertion to get green.
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  auditRegistryDelta,
  checkAttestations,
  checkCompatibilityLevel,
  classifyRegistryDelta,
  compareSnapshot,
  readBaseSnapshot,
  stableStringify,
} from "@yourfriendaaron/conformance";
// FILL IN: the module that exports your app's registry, and its export name.
import { registry } from "../src/capabilities/index.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SNAPSHOT = new URL("../capability-snapshot.json", import.meta.url);
const committed = readFileSync(SNAPSHOT, "utf8");
const committedEntries = JSON.parse(committed) as Record<string, unknown>[];
/** The merge base's copy, the previous side of the compatibility check. */
const base = readBaseSnapshot({ root: ROOT, path: relative(ROOT, fileURLToPath(SNAPSHOT)) });

const MATRIX = new URL("../surface-matrix.json", import.meta.url);
const committedMatrix = readFileSync(MATRIX, "utf8");

function live(): ReturnType<typeof registry.serialize> {
  return registry.serialize();
}

/** The committed entries with one field of the first capability moved; the others stay as committed. */
function mutated(overrides: Record<string, unknown>): Record<string, unknown>[] {
  return committedEntries.map((entry, index) => (index === 0 ? { ...entry, ...overrides } : entry));
}

describe("the committed snapshot is the live registry", () => {
  it("holds a capability, so the comparisons below are not empty-file artefacts", () => {
    expect(live().length).toBeGreaterThan(0);
  });

  it("matches, so nothing has moved since it was written", () => {
    const diff = compareSnapshot(live(), committed);
    expect(diff.matches, diff.message).toBe(true);
  });

  it("is byte-identical to what stableStringify renders, so regeneration is mechanical", () => {
    expect(stableStringify(live())).toBe(committed);
  });
});

describe("the committed surface matrix is the live registry's", () => {
  type Row = Record<string, { offered: boolean; fact: string } | string>;
  const SURFACES = ["rest", "mcp", "ui", "job", "cli"] as const;

  it("is byte-identical to what stableStringify renders of surfaceMatrix()", () => {
    expect(stableStringify(registry.surfaceMatrix())).toBe(committedMatrix);
  });

  it("has a row for every capability in the snapshot", () => {
    const rows = JSON.parse(committedMatrix) as Row[];
    expect(rows.map((row) => row["capability"])).toEqual(
      committedEntries.map((entry) => entry["name"]),
    );
  });

  it("does not match a matrix with a moved cell, so the comparison above is not vacuous", () => {
    const moved = (JSON.parse(committedMatrix) as Row[]).map((row, index) =>
      index === 0 ? { ...row, mcp: { offered: false, fact: "moved" } } : row,
    );
    expect(stableStringify(moved)).not.toBe(committedMatrix);
    expect(stableStringify(registry.surfaceMatrix())).not.toBe(stableStringify(moved));
  });

  // FILL IN: once the app declares a withholding fact (`inference`, `learning`
  // or `confirmed_by`), name that capability and assert its cell, as the worked
  // version does for `request_invoice_summary`. A matrix of nothing but
  // defaults proves no derivation ran (`CAP-15`, `MCP-15`).
  it("gives every cell a deciding fact", () => {
    for (const row of JSON.parse(committedMatrix) as Row[]) {
      for (const surface of SURFACES) {
        const cell = row[surface];
        const label = `${String(row["capability"])}.${surface}`;
        expect(typeof cell === "object" && cell.fact.length > 0, label).toBe(true);
      }
    }
  });
});

const BASE = base === undefined ? "no base snapshot on the base branch yet" : "the base snapshot";
if (base === undefined) {
  console.warn(`capability-snapshot: ${BASE}; skipping the base comparison (the first commit to carry one).`);
}

describe("the compatibility level is wired to the merge base (API-15a)", () => {
  // A regenerated snapshot in this tree is not the previous shape: the base is.
  it.skipIf(base === undefined)(`passes the live registry against ${BASE}`, () => {
    const verdict = checkCompatibilityLevel({ previous: base?.entries ?? [], current: live() });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("refuses a breaking delta at the unchanged level, and passes once the level rises", () => {
    const removed = committedEntries.filter((_entry, index) => index > 0);
    const refused = checkCompatibilityLevel({ previous: committedEntries, current: removed });
    expect(refused.ok).toBe(false);
    const raised = removed.map((entry) => ({ ...entry, compat_level: 2 }));
    const passed = checkCompatibilityLevel({ previous: committedEntries, current: raised });
    expect(passed.ok, passed.report).toBe(true);
  });
});

describe("the classifier and the delta gate are wired", () => {
  it("finds no delta between the snapshot and the live registry", () => {
    expect(classifyRegistryDelta(committedEntries, live())).toEqual([]);
  });

  it("names a surface added to a committed capability", () => {
    // `surface_added` rather than `scope_widened`: it needs no app-specific
    // scope prefix and proves the same wiring.
    const withoutSurfaces = mutated({ surfaces: [] });
    expect(
      classifyRegistryDelta(withoutSurfaces, committedEntries).map((finding) => finding.kind),
    ).toEqual(["surface_added"]);
  });

  it("names a notification kind added to a committed capability", () => {
    const withoutNotifies = mutated({ notifies: null });
    const withKind = mutated({ notifies: ["example.kind_added"] });
    expect(
      classifyRegistryDelta(withoutNotifies, withKind).map((finding) => finding.kind),
    ).toEqual(["notification_kind_added"]);
  });

  it("refuses a widening that carries no approval marker", () => {
    const previous = stableStringify(mutated({ surfaces: [] }));
    const verdict = auditRegistryDelta({ previous, current: committed });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved.map((finding) => finding.kind)).toContain("surface_added");
    // The report prints the marker that would approve it (director's word).
    expect(verdict.report).toContain("approved_on");
  });

  it("passes against an unchanged snapshot", () => {
    const verdict = auditRegistryDelta({ previous: committed, current: stableStringify(live()) });
    expect(verdict.ok, verdict.report).toBe(true);
  });
});

describe("the attestation check is wired", () => {
  it("finds no unattested opt-out in the committed snapshot", () => {
    const verdict = checkAttestations(committed);
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("would catch an opt-out with no re-attest date, so the pass above is not vacuous", () => {
    const unattested = mutated({ rate_limit: { none: true, reason: "bounded upstream" } });
    const verdict = checkAttestations(stableStringify(unattested));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind)).toContain("missing");
    expect(verdict.report).toContain("CAP-17");
  });
});
