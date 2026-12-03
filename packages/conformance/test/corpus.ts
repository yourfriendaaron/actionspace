/**
 * What the pack's tests share for reading citations: the generated table's
 * rows, and a cite held to the contract file it names.
 */

import { existsSync } from "node:fs";
import { expect } from "vitest";
import { cite } from "../src/cite.js";

/** `name -> enforces` for the rows under `## <heading>` of the generated enforcement table, in order. */
export function tableRows(markdown: string, heading: string): Map<string, string[]> {
  const rest = markdown.slice(markdown.indexOf(`## ${heading}\n`));
  const end = rest.indexOf("\n## ", 1);
  const rows = new Map<string, string[]>();
  for (const line of (end === -1 ? rest : rest.slice(0, end)).split("\n")) {
    const cells = line.split(" | ");
    const name = /^\| `([A-Za-z0-9-]+)`$/.exec(cells[0] ?? "")?.[1];
    if (name !== undefined) rows.set(name, [...(cells[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""));
  }
  return rows;
}

/** A contract rule ID: capitals, a hyphen, a number, and a sub-rule's letter. */
export function isRuleId(token: string): boolean {
  return /^[A-Z]{2,6}-\d{1,3}[a-z]?$/.test(token);
}

/** Whether a non-ID citation (e.g. `STACK.md`, which has no rule IDs) names a real file at the repository root. */
export function rootFileExists(name: string): boolean {
  return existsSync(new URL(`../../../${name}`, import.meta.url));
}

const CITE = /\b([A-Z]{2,6}-\d{1,3}[a-z]?) \(node_modules\/@yourfriendaaron\/contracts\/[^)]+\)/g;

/**
 * Asserts `text` carries at least one `<ID> (<adopter path>)`, each the generated
 * index's own text for an active ID (`cite`), and one of them for an ID in `among`.
 */
export function expectCites(text: string, label: string, among?: readonly string[]): void {
  const cites = [...text.matchAll(CITE)];
  expect(cites.length, `${label} carries a cite`).toBeGreaterThan(0);
  for (const [whole, id] of cites) expect(whole, `${label} cites ${id ?? ""}`).toBe(cite(id ?? ""));
  if (among !== undefined) {
    expect(cites.map(([, id]) => id).filter((id) => among.includes(id ?? "")), `${label} cites one of ${among.join(", ")}`).not.toEqual([]);
  }
}
