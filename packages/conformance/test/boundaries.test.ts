/**
 * The layer boundaries fire on the arrows they forbid and stay quiet on the
 * arrows `ARCH-01` draws. They read a resolved dependency graph, so the
 * fixtures are trees on disk under `test/fixtures/boundaries/`:
 *
 *   - `violating/` breaks twelve of the thirteen rules, once per clause, and is
 *     acyclic so `no-circular` stays out of the exact-set assertion.
 *   - `circular/` is a two-module cycle, so only `no-circular` fires.
 *   - `clean/` draws the permitted arrows; a rule one character too wide fails
 *     every correct app (`WF-18`).
 *   - `renamed/` uses `RENAMED_LAYER_PATHS`, catching a back-reference written
 *     as the literal `apps/$1/` rather than derived from the configured paths.
 *
 * Cruised with `baseDir` at the tree root so paths read `apps/crm/src/...`;
 * otherwise the `packages/` prefix would trip `no-package-to-app` everywhere.
 */

import { cruise } from "dependency-cruiser";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { expectCites, tableRows } from "./corpus.js";
import { cite } from "../src/cite.js";
import { renderEnforcementTable } from "../src/enforcement-table.js";
import type { LayerPaths } from "../src/boundaries/index.js";
import {
  BOUNDARY_ENFORCES,
  BOUNDARY_RULE_NAMES,
  boundaryRules,
  layerBoundaries,
} from "../src/boundaries/index.js";

/** Renames every layer, app root included; shared by the `renamed/` tree and the derived-expression assertions. */
const RENAMED_LAYER_PATHS: LayerPaths = {
  surfaces: "(?:^|/)services/([^/]+)/http/",
  capabilities: "(?:^|/)services/([^/]+)/operations/",
  domain: "(?:^|/)services/([^/]+)/core/",
  persistence: "(?:^|/)services/([^/]+)/store/",
  connectors: "(?:^|/)services/([^/]+)/vendors/",
  interface: "(?:^|/)services/([^/]+)/web/",
  app: "(?:^|/)services/([^/]+)/",
  packages: "(?:^|/)libs/[^/]+/",
};

/** One line per violation, in the form the assertions read. */
async function violationsIn(fixture: string, paths?: LayerPaths): Promise<string[]> {
  const baseDir = fileURLToPath(new URL(`./fixtures/boundaries/${fixture}/`, import.meta.url));
  const boundaries = paths === undefined ? layerBoundaries() : layerBoundaries(paths);
  const result = await cruise(["."], {
    validate: true,
    ruleSet: { forbidden: boundaries.forbidden },
    baseDir,
    ...boundaries.options,
  });
  if (typeof result.output === "string") throw new Error("expected a cruise result, got a report");
  return result.output.summary.violations
    .map((violation) => `${violation.rule.name}: ${violation.from} -> ${violation.to}`)
    .sort();
}

describe("the layer boundaries", () => {
  it("forbids exactly these arrows in the violating tree, and no others", async () => {
    // One arrow per clause, so no clause can be deleted without a test going red.
    expect(await violationsIn("violating")).toEqual([
      "no-capability-to-persistence: apps/crm/src/capabilities/firm.ts -> apps/crm/src/db/schema.ts",
      "no-cross-app-dependency: apps/billing/src/domain/invoice.ts -> apps/crm/src/domain/firm.ts",
      "no-cross-domain-dependency: apps/crm/src/capabilities/sales/order.ts -> apps/crm/src/connectors/billing/gateway.ts",
      "no-cross-domain-dependency: apps/crm/src/capabilities/sales/order.ts -> apps/crm/src/domain/billing/invoice.ts",
      "no-cross-domain-dependency: apps/crm/src/domain/sales/customer.ts -> apps/crm/src/db/billing/schema.ts",
      "no-domain-to-connector: apps/crm/src/db/billing/schema.ts -> apps/crm/src/connectors/billing/gateway.ts",
      "no-domain-to-connector: apps/crm/src/domain/sales/customer.ts -> apps/crm/src/connectors/sales/vendor.ts",
      "no-interface-below-capabilities: apps/crm/ui/app.ts -> apps/crm/src/db/schema.ts",
      "no-package-to-app: packages/shared/index.ts -> apps/crm/src/domain/firm.ts",
      "no-surface-below-capabilities: apps/crm/src/surfaces/rest.ts -> apps/crm/src/db/schema.ts",
      "no-surface-to-connector: apps/crm/src/surfaces/rest.ts -> apps/crm/src/connectors/sales/vendor.ts",
      "no-surface-to-connector: apps/crm/ui/app.ts -> apps/crm/src/connectors/sales/vendor.ts",
      "no-upward-from-capabilities: apps/crm/src/capabilities/firm.ts -> apps/crm/src/surfaces/rest.ts",
      "no-upward-from-connectors: apps/crm/src/connectors/billing/gateway.ts -> apps/crm/src/capabilities/firm.ts",
      "no-upward-from-connectors: apps/crm/src/connectors/billing/gateway.ts -> apps/crm/src/surfaces/rest.ts",
      "no-upward-from-domain: apps/crm/src/domain/firm.ts -> apps/crm/src/capabilities/firm.ts",
      "no-upward-from-persistence: apps/billing/src/db/schema.ts -> apps/billing/src/domain/invoice.ts",
    ]);
  });

  it("reports nothing on a tree that draws the arrows the contract permits", async () => {
    expect(await violationsIn("clean")).toEqual([]);
  });

  it("catches a cycle, and reports only the cycle", async () => {
    expect(await violationsIn("circular")).toEqual([
      "no-circular: apps/crm/src/domain/a.ts -> apps/crm/src/domain/b.ts",
    ]);
  });

  it("reads a renamed app root, and reports the two arrows that tree breaks", async () => {
    // Six arrows under `services/`: four legal, one cross-domain, one cross-app.
    // A literal `apps/$1/` back-reference yields seven; one too wide yields one.
    expect(await violationsIn("renamed", RENAMED_LAYER_PATHS)).toEqual([
      "no-cross-app-dependency: services/billing/core/invoice.ts -> services/crm/core/firm.ts",
      "no-cross-domain-dependency: services/crm/operations/sales/order.ts -> services/crm/core/billing/invoice.ts",
    ]);
  });

  it("leaves no rule untested", async () => {
    // A rule nobody can make fire enforces nothing.
    const fired = new Set(
      [...(await violationsIn("violating")), ...(await violationsIn("circular"))].map(
        (line) => line.split(":")[0],
      ),
    );
    expect(BOUNDARY_RULE_NAMES.filter((name) => !fired.has(name))).toEqual([]);
  });

  it("takes the layer paths as options, so a renamed directory is configuration", () => {
    const renamed = boundaryRules(RENAMED_LAYER_PATHS);
    const surfaceRule = renamed.find((rule) => rule.name === "no-surface-below-capabilities");
    expect(surfaceRule?.from.path).toBe("(?:^|/)services/([^/]+)/http/");
    expect(renamed.map((rule) => rule.name)).toEqual(BOUNDARY_RULE_NAMES);

    // `$1`/`$2` are substituted from the `from` path's groups, so each must name a root `from` can match.
    const crossApp = renamed.find((rule) => rule.name === "no-cross-app-dependency");
    expect(crossApp?.to.pathNot).toBe("(?:^|/)services/$1/");

    const crossDomain = renamed.find((rule) => rule.name === "no-cross-domain-dependency");
    expect(crossDomain?.from.path).toContain("(?:^|/)services/([^/]+)/vendors/([^/]+)/");
    expect(crossDomain?.to.path).toContain("(?:^|/)services/$1/core/([^/]+)/");
    expect(crossDomain?.to.pathNot).toContain("(?:^|/)services/$1/store/$2/");
  });

  it("derives the cross-app rule's same-app exemption under the default paths", () => {
    const crossApp = boundaryRules().find((rule) => rule.name === "no-cross-app-dependency");
    expect(crossApp?.to.pathNot).toBe("(?:^|/)apps/$1/");
  });
});

describe("the boundary catalog", () => {
  const rows = tableRows(renderEnforcementTable({}), "Layer boundaries");

  it("lists every boundary rule with its enforces, and nothing else", () => {
    expect(BOUNDARY_RULE_NAMES.length).toBeGreaterThan(5);
    expect([...rows.keys()]).toEqual(BOUNDARY_RULE_NAMES);
    expect(Object.keys(BOUNDARY_ENFORCES).sort()).toEqual([...BOUNDARY_RULE_NAMES].sort());
    for (const name of BOUNDARY_RULE_NAMES) expect(rows.get(name), name).toEqual(BOUNDARY_ENFORCES[name]);
  });

  it("enforces only active rules", () => {
    for (const [name, ids] of Object.entries(BOUNDARY_ENFORCES)) {
      expect(ids.length, name).toBeGreaterThan(0);
      for (const id of ids) expect(() => cite(id), `${name}: ${id}`).not.toThrow();
    }
  });

  it("carries a cite in every rule's comment, and each cite names a file that defines the rule", () => {
    for (const rule of boundaryRules()) expectCites(rule.comment, rule.name);
  });

  it("sets every rule to error, for the reason the guide gives", () => {
    // A warning is a finding nobody acts on (guides/enforcement.md, "Turning the pack on").
    for (const rule of boundaryRules()) expect(rule.severity, rule.name).toBe("error");
  });
});
