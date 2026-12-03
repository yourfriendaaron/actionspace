/**
 * Every set of pins a test holds equal moves in one Renovate pull request.
 * peer-floors.test.ts holds the conformance pack's TypeScript pin to the
 * override that pins the compiler the root's TS 6 wrapper runs
 * (pnpm-workspace.yaml).
 * A pull request that moves one member of such a set and not the others can
 * never go green, so each set resolves to one `groupName` in renovate.json
 * for a minor and a patch update.
 *
 * The rules are applied as Renovate applies them: in order, each rule whose
 * every matcher matches, the last `groupName` winning. A rule that sets a
 * `groupName` with a matcher this file does not read fails the test, so a
 * new matcher is read here before it can split a set unseen.
 *
 * renovate.json sets updateNotScheduled false:
 * Renovate's default updates an open branch off schedule, so every push to
 * main rebased the weekly batch and reran the gate.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface Rule {
  matchPackageNames?: string[];
  matchDepNames?: string[];
  matchDepTypes?: string[];
  matchFileNames?: string[];
  matchUpdateTypes?: string[];
  matchDatasources?: string[];
  groupName?: string;
  [key: string]: unknown;
}

interface Dependency {
  file: string;
  depType: string;
  depName: string;
  packageName: string;
}

const READ = new Set(["matchPackageNames", "matchDepNames", "matchDepTypes", "matchFileNames", "matchUpdateTypes", "matchDatasources"]);

const renovate = JSON.parse(readFileSync(join(REPO, "renovate.json"), "utf8")) as { packageRules: Rule[] };

/** Renovate's name patterns: an exact name, a glob (`@carbon/**`), a `/regex/`, and `!` negation. */
function matchesNames(patterns: readonly string[], name: string): boolean {
  const positive = patterns.filter((pattern) => !pattern.startsWith("!"));
  const negative = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  const one = (pattern: string): boolean => {
    if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
      const end = pattern.lastIndexOf("/");
      return new RegExp(pattern.slice(1, end), pattern.slice(end + 1)).test(name);
    }
    if (pattern.includes("*")) {
      const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
      return new RegExp(`^${source}$`).test(name);
    }
    return pattern === name;
  };
  return (positive.length === 0 || positive.some(one)) && !negative.some(one);
}

function groupOf(dependency: Dependency, updateType: string): string | undefined {
  let group: string | undefined;
  for (const rule of renovate.packageRules) {
    if (rule.groupName === undefined) continue;
    const unread = Object.keys(rule).filter((key) => key.startsWith("match") && !READ.has(key));
    expect(unread, `renovate.json's "${rule.groupName}" rule uses a matcher this test does not read`).toEqual([]);
    const matches =
      (rule.matchPackageNames === undefined || matchesNames(rule.matchPackageNames, dependency.packageName)) &&
      (rule.matchDepNames === undefined || matchesNames(rule.matchDepNames, dependency.depName)) &&
      (rule.matchDepTypes === undefined || rule.matchDepTypes.includes(dependency.depType)) &&
      (rule.matchFileNames === undefined || matchesNames(rule.matchFileNames, dependency.file)) &&
      (rule.matchUpdateTypes === undefined || rule.matchUpdateTypes.includes(updateType)) &&
      (rule.matchDatasources === undefined || rule.matchDatasources.includes("npm"));
    if (matches) group = rule.groupName;
  }
  return group;
}

interface Manifest {
  devDependencies?: Record<string, string>;
}

/** `npm:typescript@6.0.2` is the package `typescript`; anything else is its own key. */
const aliased = (key: string, specifier: string): string => /^npm:(@?[^@]+)@/.exec(specifier)?.[1] ?? key;

/** The override pnpm-workspace.yaml writes for the compiler under the root's TS 6 wrapper. */
const OVERRIDE_KEY = "@typescript/typescript6>@typescript/old";
const workspace = readFileSync(join(REPO, "pnpm-workspace.yaml"), "utf8");
const override = new RegExp(`^\\s+"${OVERRIDE_KEY.replace(/[/>]/g, "\\$&")}":\\s*"([^"]+)"`, "m").exec(workspace)?.[1];

const conformance = JSON.parse(readFileSync(join(REPO, "packages/conformance/package.json"), "utf8")) as Manifest;
const typescriptSet: Dependency[] = [
  { file: "packages/conformance/package.json", depType: "devDependencies", depName: "typescript", packageName: aliased("typescript", conformance.devDependencies?.["typescript"] ?? "") },
  { file: "pnpm-workspace.yaml", depType: "overrides", depName: OVERRIDE_KEY, packageName: aliased(OVERRIDE_KEY, override ?? "") },
];

describe("pins a test holds equal share one Renovate group", () => {
  it("finds the sets to read", () => {
    expect(override, `pnpm-workspace.yaml overrides ${OVERRIDE_KEY}`).toMatch(/^npm:typescript@/);
  });

  for (const { name, members } of [{ name: "the conformance pack's typescript and the compiler override", members: typescriptSet }]) {
    for (const updateType of ["minor", "patch"]) {
      it(`${name} (${updateType})`, () => {
        const groups = members.map((member) => groupOf(member, updateType));
        expect(groups[0], `${members[0]!.depName} is in a group`).toBeDefined();
        expect(new Set(groups).size, `${members.map((member) => `${member.file} ${member.depName}`).join(", ")}: ${groups.join(", ")}`).toBe(1);
      });
    }
  }

  for (const file of ["renovate.json"]) {
    it(`${file} leaves an open branch alone off schedule, so a push to main never rebases it`, () => {
      const config = JSON.parse(readFileSync(join(REPO, file), "utf8")) as { updateNotScheduled?: boolean; schedule?: string[]; rebaseWhen?: string };
      expect(config.schedule, "a schedule is in use").toBeDefined();
      expect(config.rebaseWhen).toBe("conflicted");
      expect(config.updateNotScheduled, "Renovate's default updates open branches off schedule").toBe(false);
    });
  }

  it("reads a split: a group rule over one member alone puts the set in two groups", () => {
    const [devPin, overridden] = typescriptSet;
    renovate.packageRules.push({ matchDepTypes: ["devDependencies"], matchPackageNames: ["typescript"], groupName: "split" });
    try {
      expect(groupOf(devPin!, "patch")).toBe("split");
      expect(groupOf(overridden!, "patch")).not.toBe("split");
    } finally {
      renovate.packageRules.pop();
    }
  });
});
