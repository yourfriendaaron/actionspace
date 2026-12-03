/**
 * The core inventory (`SCOPE-02`): every kernel area, a directory under
 * `packages/kernel/src/capabilities/`, and every package, a directory under
 * `packages/`, is listed in `contracts/scope.md` "The inventory", once, and
 * every listed one is there. A new area or package fails here until the
 * director's word lists it.
 * Binds to the inventory table's tier rows and backticked names, never to wording.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TIERS = ["core", "optional", "internal"] as const;

const directories = (path: string): string[] =>
  readdirSync(join(ROOT, path), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/** The inventory table's rows: each tier's kernel areas and packages, as listed. */
function inventory(): Record<(typeof TIERS)[number], { areas: string[]; packages: string[] }> {
  const scope = readFileSync(join(ROOT, "contracts/scope.md"), "utf8");
  const section = scope.split(/^## The inventory$/m)[1];
  if (section === undefined) throw new Error('contracts/scope.md: no "The inventory" section');
  const names = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
  const rows = new Map<string, { areas: string[]; packages: string[] }>();
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const tier = cells[1] ?? "";
    if (!(TIERS as readonly string[]).includes(tier)) continue;
    if (rows.has(tier)) throw new Error(`contracts/scope.md: the ${tier} tier is listed twice`);
    rows.set(tier, { areas: names(cells[2] ?? ""), packages: names(cells[3] ?? "") });
  }
  for (const tier of TIERS) if (!rows.has(tier)) throw new Error(`contracts/scope.md: no ${tier} row in the inventory`);
  return Object.fromEntries(rows) as ReturnType<typeof inventory>;
}

const listed = (kind: "areas" | "packages"): string[] => TIERS.flatMap((tier) => inventory()[tier][kind]);

describe("the core inventory (SCOPE-02)", () => {
  it("lists every kernel area under packages/kernel/src/capabilities/, and no area that is gone", () => {
    expect(directories("packages/kernel/src/capabilities")).toEqual([...listed("areas")].sort());
  });

  it("lists every package under packages/, and no package that is gone", () => {
    expect(directories("packages")).toEqual([...listed("packages")].sort());
  });

  it("lists each name in one tier only", () => {
    for (const kind of ["areas", "packages"] as const) {
      const names = listed(kind);
      expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
    }
  });
});
