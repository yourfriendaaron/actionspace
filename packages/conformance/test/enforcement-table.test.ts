/**
 * The enforcement table is the pack's own metadata: every lint rule, boundary
 * and check once, and every ID they hold indexed to an active rule.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHECKS } from "../src/checks.js";
import { cite } from "../src/cite.js";
import { renderEnforcementTable } from "../src/enforcement-table.js";
import { BOUNDARY_ENFORCES, BOUNDARY_RULE_NAMES } from "../src/index.js";
import { rules } from "../src/eslint/index.js";
import { tableRows } from "./corpus.js";

const table = renderEnforcementTable(rules);

/** The table's "By rule id" index: each id to the lint rules, boundaries and checks named on its line. */
const indexOf = (markdown: string): Map<string, string[]> =>
  new Map(
    [...markdown.slice(markdown.indexOf("## By rule id")).matchAll(/^- (\S+).*?: (`.+)$/gm)].map((m) => [
      m[1] ?? "",
      [...(m[2] ?? "").matchAll(/`([^`]+)`/g)].map((n) => n[1] ?? ""),
    ]),
  );

/**
 * The checks that keep an app on a library path or read the repository for a
 * rule, each with the ids the table names on it. An id here is off the binding
 * list because this check holds it, so the table is where a reader finds it.
 */
const HOLDS: Readonly<Record<string, readonly string[]>> = {
  "no-hand-mounted-surface": ["API-13", "API-18", "CAP-13", "MCP-03", "MCP-06", "MCP-08", "MCP-16b", "MCP-20", "SEC-01a"],
  checkUnauthenticatedRoutes: ["SEC-01a"],
  "no-identity-sdk-outside-kernel": ["AUTHZ-01", "JWT-03a", "JWT-04a", "JWT-05a", "JWT-06", "JWT-07a", "SEC-10", "SEC-15"],
  "audit-through-library": ["AUD-01a", "AUD-06a", "AUD-08a", "AUD-10"],
  "no-hand-built-envelope": ["CAP-11"],
  "no-raw-console": ["ERR-09a", "OBS-09a"],
  "migrations-through-runner": ["DATA-03", "DATA-04"],
  checkMigrationsAppendOnly: ["DATA-03", "DATA-04"],
  checkMigrations: ["CONN-03a", "DATA-12a", "IDN-08a"],
  auditRegistryDelta: ["CAP-26"],
  compareSnapshot: ["JWT-15a"],
  "capability-file-path": ["CAP-04"],
  checkEnvironmentManifest: ["JWT-18a", "MCP-16a", "MCP-21a", "WF-21a", "WF-21b", "WF-21c"],
  checkRoleSplit: ["AUD-02a", "DATA-01a", "DATA-05a"],
  checkRowLevelSecurity: ["DATA-21a"],
  "connector-yields-no-session": ["CONN-04a"],
  "no-delegated-token-outside-connector": ["CONN-05a"],
  "no-vendor-call-outside-connector": ["ARCH-18"],
  "no-resident-runtime": ["ARCH-21a"],
  "no-raw-security-header": ["SEC-17a"],
  checkSupplyChainConfig: ["SEC-19b"],
  checkMustLogTests: ["OBS-05b"],
  checkAutoConfirm: ["WF-03a"],
  "check-docs": ["PLAN-01a"],
};

describe("the enforcement table", () => {
  it("lists every check of the register with its enforces", () => {
    const rows = tableRows(table, "Checks");
    expect([...rows.keys()]).toEqual(CHECKS.map((check) => check.name));
    for (const check of CHECKS) expect(rows.get(check.name), check.name).toEqual(check.enforces);
  });

  it("indexes every enforced ID to the rules and checks that hold it", () => {
    const index = new Map(
      [...table.slice(table.indexOf("## By rule id")).matchAll(/^- (\S+).*?: (`.+)$/gm)].map((m) => [
        m[1] ?? "",
        [...(m[2] ?? "").matchAll(/`([^`]+)`/g)].map((n) => n[1]),
      ]),
    );
    const held = new Map<string, string[]>();
    const add = (name: string, ids: readonly string[]): void => {
      for (const id of ids) held.set(id, [...(held.get(id) ?? []), name]);
    };
    for (const [name, rule] of Object.entries(rules)) add(name, rule.meta.docs?.enforces ?? []);
    for (const name of BOUNDARY_RULE_NAMES) add(name, BOUNDARY_ENFORCES[name] ?? []);
    for (const check of CHECKS) add(check.name, check.enforces);
    expect(Object.fromEntries(index)).toEqual(Object.fromEntries(held));
    expect(table).toContain(`- ${cite("DATA-09")}: \`checkMigrations\``);
  });

  it.each(Object.entries(HOLDS))("names on %s each rule it holds an app to", (name, ids) => {
    for (const id of ids) expect(indexOf(table).get(id), `${id} in the index`).toContain(name);
    const section = tableRows(table, "Lint rules").has(name) ? "Lint rules" : "Checks";
    expect(tableRows(table, section).get(name), `${name} under ${section}`).toEqual(expect.arrayContaining([...ids]));
  });

  it("fails that reading when a check drops an id, or another check takes it", () => {
    const { enforces: _dropped, ...docs } = rules["no-hand-built-envelope"].meta.docs ?? { description: "" };
    const without = renderEnforcementTable({ ...rules, "no-hand-built-envelope": { meta: { docs: { ...docs, enforces: [] } } } });
    expect(indexOf(without).get("CAP-11")).toBeUndefined();
    const moved = renderEnforcementTable({ ...rules, "no-hand-built-envelope": { meta: { docs: { ...docs, enforces: [] } } }, "another-rule": { meta: { docs: { description: "x", enforces: ["CAP-11"] } } } });
    expect(indexOf(moved).get("CAP-11")).toEqual(["another-rule"]);
  });

  it("throws on a rule that enforces an unknown ID", () => {
    const unknown = { "no-such": { meta: { docs: { description: "x", enforces: ["ARCH-12"] } } } };
    expect(() => renderEnforcementTable(unknown)).toThrow("no rule ARCH-12");
  });

  it("keeps a pipe in a description inside its cell", () => {
    const piped = renderEnforcementTable({ "a-rule": { meta: { docs: { description: "a | b", enforces: ["CAP-02"] } } } });
    expect(piped).toContain("| `a-rule` | `CAP-02` | a \\| b |");
  });

  it("ships as a bin an adopter runs", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      bin: Record<string, string>;
    };
    expect(manifest.bin["enforcement-table"]).toBe("./bin/enforcement-table.mjs");
  });
});
