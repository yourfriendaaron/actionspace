/**
 * This repository's doctrine tree as a whole: nothing generated is tracked, the
 * router skill does not exist, the always-on page cites no rule a check holds,
 * every rule is in exactly one class, no tracked file cites a rule no contract
 * defines or a decision record the tree does not hold, the binding list is
 * stated once with every listed rule under exactly one of its five headings,
 * and every rung of the scaling guide carries its six fields.
 * Binds to paths, rule IDs, field labels and counts, never to wording.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHECKS } from "../src/checks.js";
import { rules } from "../src/eslint/index.js";
import { BOUNDARY_ENFORCES } from "../src/index.js";
import { RULE_CITES } from "../src/rule-cites.generated.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const tracked = (...pathspecs: string[]): string[] =>
  execFileSync("git", ["ls-files", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const markdownIn = (dir: string): string[] =>
  readdirSync(join(ROOT, dir))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(dir, name));

/** The binding list of a contracts README: every id between its label and "Rule status tags". */
const LABEL = "**The binding list.**";
const bindingIds = (readme: string): string[] => {
  const start = readme.indexOf(LABEL);
  const end = readme.indexOf("## Rule status tags");
  if (start < 0 || end < start) throw new Error("contracts/README.md: no binding list before \"Rule status tags\"");
  return [...readme.slice(start + LABEL.length, end).matchAll(/`([A-Z]{2,6}-\d{2}[a-z]?)`/g)].map((match) => match[1] ?? "");
};

/**
 * The rule-shaped tokens of a text that carry a contract's prefix and that no
 * contract defines, in order: a citation of a rule that is not there.
 */
const undefinedIds = (text: string, defined: ReadonlySet<string>): string[] => {
  const prefixes = new Set([...defined].map((id) => id.slice(0, id.indexOf("-"))));
  return [...new Set([...text.matchAll(/\b([A-Z]{2,6})-\d{2}[a-z]?\b/g)].filter((match) => prefixes.has(match[1] ?? "")).map((match) => match[0]))].filter(
    (id) => !defined.has(id),
  );
};

/**
 * The decision records a text names that the tree does not hold. A contract's
 * fenced block is an adopter's example, so what it names is not this tree's.
 */
const missingRecords = (text: string, held: ReadonlySet<string>, fencesAreExamples: boolean): string[] => {
  const read = fencesAreExamples ? text.replace(/^```[\s\S]*?^```/gm, "") : text;
  return [...new Set([...read.matchAll(/\bdocs\/adr\/[\w.-]+\.md\b/g)].map((match) => match[0]))].filter((record) => !held.has(record));
};

/**
 * Every undefined id the tree holds, by the test that plants it as the id its
 * check must refuse. This file's own are its fixtures here and below, and it
 * names the others' too.
 */
const SELF = "packages/conformance/test/doctrine-tree.test.ts";
const PLANTED_IDS: Readonly<Record<string, readonly string[]>> = {
  "packages/conformance/test/cite.test.ts": ["SEC-00"],
  "packages/conformance/test/enforcement-table.test.ts": ["ARCH-12"],
  "packages/contracts/test/check-docs.test.ts": ["DATA-99"],
  [SELF]: ["SEC-00", "SEC-01z", "WF-04", "WF-13z", "WF-99"],
};

/**
 * A change file is the record of the release that shipped it, so it keeps
 * the rule ids it cited when a later release retires them; a change file
 * citing any other undefined id is still refused.
 */
const CHANGES = "packages/contracts/upgrade/changes/";
// Spelled from their numbers, so this file cites none of them itself.
const RETIRED = new Set([
  ...["11", "12", "13", "13a", "13b", "13c", "13d", "13e", "13f", "13g", "23a", "23b", "30", "31", "32", "33", "34", "37"].map((n) => `WF-${n}`),
  ...["17f"].map((n) => `DATA-${n}`),
]);

describe("the doctrine tree", () => {
  it("tracks nothing a command generates", () => {
    expect(tracked(".actionspace", "*.generated.*")).toEqual([]);
  });

  it("has no router skill, and every harness skill is a shipped one", () => {
    expect(tracked().filter((path) => path.includes("doctrine-router"))).toEqual([]);
    const shipped = readdirSync(join(ROOT, "templates/skills"));
    for (const skill of readdirSync(join(ROOT, ".claude/skills"))) expect(shipped).toContain(skill);
  });

  it("cites no rule on the always-on page that a lint rule, boundary or check holds", () => {
    const held = new Set([
      ...Object.values(rules).flatMap((rule) => rule.meta.docs?.enforces ?? []),
      ...Object.values(BOUNDARY_ENFORCES).flat(),
      ...CHECKS.flatMap((check) => check.enforces),
    ]);
    const cited = [...read("AGENTS.md").matchAll(/\b[A-Z]{2,6}-\d{1,3}[a-z]?\b/g)].map((match) => match[0]);
    expect(cited.filter((id) => held.has(id))).toEqual([]);
  });

  it("puts every rule in exactly one class: checked, binding or advice", () => {
    const held = new Set([
      ...Object.values(rules).flatMap((rule) => rule.meta.docs?.enforces ?? []),
      ...Object.values(BOUNDARY_ENFORCES).flat(),
      ...CHECKS.flatMap((check) => check.enforces),
    ]);
    const readme = read("contracts/README.md");
    const binding = new Set(bindingIds(readme));
    const advice = new Set<string>();
    for (const file of markdownIn("contracts")) {
      let prefix = "";
      for (const line of read(file).split("\n")) {
        const rule = line.match(/^\s*(?:\d+\.\s+)?`([A-Z]{2,6})-(\d{2}[a-z]?)`\s*·( \[advice\])?/);
        const sub = line.match(/^\s*(?:-\s+)?\*\*(\d{1,2}[a-z])\.\*\*( \[advice\])?/);
        if (rule) prefix = rule[1] ?? "";
        if (rule?.[3]) advice.add(`${prefix}-${rule[2]}`);
        if (sub?.[2] && prefix) advice.add(`${prefix}-${(sub[1] ?? "").padStart(3, "0")}`);
      }
    }
    // A listed rule is binding whatever part of it a check reaches.
    const own = (id: string): string[] =>
      [binding.has(id) ? "binding" : held.has(id) && "checked", advice.has(id) && "advice"].filter(
        (name): name is string => typeof name === "string",
      );
    // A sub-rule that is neither tagged, listed nor named by a check takes its rule's class.
    const classes = (id: string): string[] => {
      const mine = own(id);
      return mine.length === 0 && /[a-z]$/.test(id) ? own(id.slice(0, -1)) : mine;
    };
    const defined = Object.keys(RULE_CITES);
    expect([...binding, ...advice].filter((id) => !defined.includes(id))).toEqual([]);
    expect(defined.filter((id) => classes(id).length !== 1).map((id) => `${id}: ${classes(id).join("+") || "none"}`)).toEqual([]);
  });

  it("states the binding list once", () => {
    const stating = [...markdownIn("contracts"), ...markdownIn("contracts/guides"), "AGENTS.md"].filter((file) => read(file).includes(LABEL));
    expect(stating).toEqual(["contracts/README.md"]);
    expect(read("contracts/README.md").split(LABEL)).toHaveLength(2);
  });

  it("names no decision record the tree does not hold, an adopter's example in a contract and a test's fixture aside", () => {
    const held = new Set(tracked("docs/adr"));
    const named = tracked()
      .filter((path) => !/^packages\/[^/]+\/test\/|^templates\/workflow\/test-[^/]+\.sh$/.test(path) && lstatSync(join(ROOT, path)).isFile())
      .flatMap((path) => missingRecords(read(path), held, path.startsWith("contracts/")).map((record) => `${path}: ${record}`));
    expect(named).toEqual([]);
  });

  it("finds a record named in prose and in code, and passes a held one and a contract's fenced example", () => {
    const held = new Set(["docs/adr/0004-kept.md"]);
    const text = "See docs/adr/0001-gone.md and `docs/adr/0004-kept.md`.\n```json\n{ \"decided_in\": \"docs/adr/0007-theirs.md\" }\n```\n";
    expect(missingRecords(text, held, true)).toEqual(["docs/adr/0001-gone.md"]);
    expect(missingRecords(text, held, false)).toEqual(["docs/adr/0001-gone.md", "docs/adr/0007-theirs.md"]);
  });

  it("cites no rule id that no contract defines, in any tracked file", () => {
    const defined = new Set(Object.keys(RULE_CITES));
    // A file whose bytes are not text holds no citation; the lockfile holds package names only; a link's target is tracked under its own path.
    const texts = tracked().filter(
      (path) => path !== "pnpm-lock.yaml" && !/\.(?:png|jpe?g|gif|ico|woff2?|ttf)$/.test(path) && lstatSync(join(ROOT, path)).isFile(),
    );
    expect(texts.length).toBeGreaterThan(300);
    const found = Object.fromEntries(
      texts
        .map((path) => [path, undefinedIds(read(path), defined).filter((id) => !(path.startsWith(CHANGES) && RETIRED.has(id))).sort()] as const)
        .filter(([, ids]) => ids.length > 0),
    );
    const named = [...new Set(Object.values(PLANTED_IDS).flat())].sort();
    expect(found).toEqual({ ...PLANTED_IDS, [SELF]: named });
  });

  it("finds an undefined id in prose, in code and in a script, and passes a defined one and an unknown prefix", () => {
    const defined = new Set(["SEC-01", "SEC-01a", "WF-03"]);
    expect(undefinedIds("see `SEC-00`, SEC-01 and (WF-13z)", defined)).toEqual(["SEC-00", "WF-13z"]);
    expect(undefinedIds("// holds SEC-01z\nexpect_out '(WF-99)'", defined)).toEqual(["SEC-01z", "WF-99"]);
    expect(undefinedIds("SEC-01a, WF-03, UTF-16, ISO-27 and SEC-123", defined)).toEqual([]);
  });

  it("names each scaling rung's signal, mechanism, what it touches, cost, reverse trigger and status, once each", () => {
    const rungs = read("contracts/guides/scale.md").split(/^### /m).slice(1);
    expect(rungs.length).toBeGreaterThan(0);
    const FIELDS = ["Signal", "Mechanism", "Touches", "Cost", "Reverse when", "Status"];
    for (const rung of rungs) {
      const fields = [...rung.matchAll(/^- \*\*([^*]+):\*\*/gm)].map((match) => match[1]).filter((field) => FIELDS.includes(field ?? ""));
      expect(fields, rung.split("\n")[0]).toEqual(FIELDS);
    }
  });
});
