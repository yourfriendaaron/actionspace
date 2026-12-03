/**
 * The enforcement table: every lint rule, layer boundary and check of the pack
 * with the rule IDs it holds, and the same set indexed by ID. Rendered from the
 * rules' own metadata; `bin/enforcement-table.mjs` writes it, and it is never
 * committed. An unknown ID throws (`cite`).
 */

import { BOUNDARY_ENFORCES, boundaryRules } from "./boundaries/index.js";
import { CHECKS } from "./checks.js";
import { cite } from "./cite.js";

/** The part of a lint rule this reads; `rules` of the `./eslint` entry fits. */
export type DocumentedRules = Readonly<
  Record<string, { meta: { docs?: { description?: string; enforces?: readonly string[] } } }>
>;

interface Row {
  name: string;
  enforces: readonly string[];
  holds: string;
}

const RULE_ID = /^[A-Z]{2,6}-\d{1,3}[a-z]?$/;

function section(heading: string, first: string, rows: readonly Row[]): string[] {
  return [
    `## ${heading}`,
    "",
    `| ${first} | Enforces | Description |`,
    "| --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| \`${row.name}\` | ${row.enforces.map((id) => `\`${id}\``).join(", ")} | ${row.holds.replaceAll("|", "\\|")} |`,
    ),
    "",
  ];
}

export function renderEnforcementTable(lintRules: DocumentedRules): string {
  const lint: Row[] = Object.entries(lintRules).map(([name, rule]) => ({
    name,
    enforces: rule.meta.docs?.enforces ?? [],
    holds: rule.meta.docs?.description ?? "",
  }));
  const boundaries: Row[] = boundaryRules().map((rule) => ({
    name: rule.name,
    enforces: BOUNDARY_ENFORCES[rule.name] ?? [],
    // The comment's first sentence says what the arrow is; the rest is the message.
    holds: rule.comment.split(/(?<=\.)\s/)[0] ?? "",
  }));
  const checks: Row[] = CHECKS.map((check) => ({ name: check.name, enforces: check.enforces, holds: check.description }));

  const byId = new Map<string, string[]>();
  for (const row of [...lint, ...boundaries, ...checks]) {
    for (const id of row.enforces) byId.set(id, [...(byId.get(id) ?? []), row.name]);
  }
  const index = [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    // A token that is not a rule ID names a root file (`STACK.md`).
    .map(([id, names]) => `- ${RULE_ID.test(id) ? cite(id) : id}: ${names.map((name) => `\`${name}\``).join(", ")}`);

  return [
    "Generated from the conformance pack's rule metadata. Each rule file's header says what it catches and misses.",
    "",
    ...section("Lint rules", "Rule", lint),
    ...section("Layer boundaries", "Rule", boundaries),
    ...section("Checks", "Check", checks),
    "## By rule id",
    "",
    ...index,
    "",
  ].join("\n");
}
