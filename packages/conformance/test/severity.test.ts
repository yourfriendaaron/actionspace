/**
 * Every pack rule sits at error in the configuration that actually runs here.
 * This repository adopts its own pack (`eslint.config.js`), and a later flat
 * config entry silently wins, so the config is resolved for every file ESLint
 * would lint across the whole tree: a per-directory override anywhere can drop
 * a rule from rung 3 to rung 5.
 *
 * Rule names come from source but the resolved config from `dist/`; `pnpm test`
 * builds first, bare `vitest` does not, so an unbuilt new rule reads as missing.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { checkSeverityFloor, severityOf } from "../src/index.js";
import { layerBoundaries } from "../src/index.js";
import plugin from "../src/eslint/index.js";
import { matchesAny } from "../src/eslint/paths.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const RULE_NAMES = Object.keys(plugin.rules);
const REACT_HOOKS = plugin.configs["reactHooks"] as { files: string[]; rules: Record<string, unknown> };
const HOOK_RULES = Object.keys(REACT_HOOKS.rules);

/** ESLint's three default extensions plus the five `eslint.config.js` names in `files`; must move with that file. */
const LINTED_EXTENSIONS = [".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".tsx", ".jsx"];

/**
 * Directories pruned from the walk; all are already ignored, and `isPathIgnored`
 * stays the authority on every other ignore. The agent worktree roots,
 * `.worktrees` and `.claude/worktrees`, are load-bearing: each worktree is a
 * full checkout, so walking them times out the primary but not a worktree,
 * breaking same-answer-in-every-checkout.
 */
const PRUNED = new Set(["node_modules", "dist", ".git", ".worktrees"]);
const PRUNED_PATHS = new Set([join(REPO, ".claude", "worktrees")]);

/**
 * Every file ESLint lints here, before ignores apply. Known gaps: directory
 * symlinks are not descended, and a path added to `ignores` has no resolved
 * config to check.
 */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!PRUNED.has(entry.name) && !PRUNED_PATHS.has(full)) walk(full);
      } else if (LINTED_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        found.push(full);
      }
    }
  };
  walk(REPO);
  return found;
}

describe("the severity floor", () => {
  it("reads the three spellings a config may use, and nothing else", () => {
    expect(severityOf(2)).toBe("error");
    expect(severityOf("error")).toBe("error");
    expect(severityOf(["error", { resources: [] }])).toBe("error");
    expect(severityOf(1)).toBe("warn");
    expect(severityOf(0)).toBe("off");
    expect(severityOf(undefined)).toBeUndefined();
    expect(severityOf({ severity: "error" })).toBeUndefined();
    // A name `Object.prototype` holds is not a severity.
    expect(severityOf("constructor")).toBeUndefined();
    expect(severityOf("toString")).toBeUndefined();
  });

  it("fails a rule downgraded to warn", () => {
    const verdict = checkSeverityFloor({
      resolved: { "actionspace/no-raw-env": ["warn"] },
      ruleNames: ["no-raw-env"],
      where: "a fixture",
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.kind).toBe("below_error");
    expect(verdict.report).toContain("rung 3 to rung 5");
  });

  it("fails a rule that is switched off, and one that is absent", () => {
    const off = checkSeverityFloor({
      resolved: { "actionspace/no-raw-env": "off" },
      ruleNames: ["no-raw-env"],
    });
    const absent = checkSeverityFloor({ resolved: {}, ruleNames: ["no-raw-env"] });
    expect(off.findings[0]?.kind).toBe("below_error");
    expect(absent.findings[0]?.kind).toBe("not_configured");
  });

  it("fails an entry it cannot read as a severity, rather than assuming error", () => {
    const verdict = checkSeverityFloor({
      resolved: { "actionspace/no-raw-env": { severity: "error" } },
      ruleNames: ["no-raw-env"],
    });
    expect(verdict.findings[0]?.kind).toBe("unreadable");
  });

  it("holds the react-hooks rules it is given by full name, absent or demoted", () => {
    expect(HOOK_RULES).toContain("react-hooks/exhaustive-deps");
    const verdict = checkSeverityFloor({
      resolved: { "actionspace/no-raw-env": "error", "react-hooks/exhaustive-deps": "warn" },
      ruleNames: ["no-raw-env"],
      qualifiedRules: ["react-hooks/exhaustive-deps", "react-hooks/rules-of-hooks"],
    });
    expect(verdict.findings.map((finding) => [finding.rule, finding.kind])).toEqual([
      ["react-hooks/exhaustive-deps", "below_error"],
      ["react-hooks/rules-of-hooks", "not_configured"],
    ]);
  });

  it("passes a rule at error, however it is spelled", () => {
    const verdict = checkSeverityFloor({
      resolved: {
        "actionspace/no-raw-env": 2,
        "actionspace/visibility-declared": ["error", { resources: ["deal_room"] }],
      },
      ruleNames: ["no-raw-env", "visibility-declared"],
    });
    expect(verdict.ok).toBe(true);
  });
});

describe("this repository's own configuration", () => {
  it("finds the files it is checking, so a silent empty set cannot pass", () => {
    expect(sourceFiles().length).toBeGreaterThan(20);
  });

  it("reaches past packages/, which is the whole reason the walk is a walk", () => {
    const files = sourceFiles().map((file) => file.slice(REPO.length));
    // Refuses re-narrowing the walk to one tree; root config files are overridable too.
    expect(files).toContain("eslint.config.js");
    expect(files.filter((file) => !file.startsWith("packages/")).length).toBeGreaterThan(1);
  });

  it("holds every pack rule, and the react-hooks rules over the files they cover, at error for every file ESLint lints here", async () => {
    // The monorepo floor is strict: every rule at error, no warn-first
    // exemption read (an adopter's input; this repository's own config
    // adopts the pack, so no rule of its may warn).
    const eslint = new ESLint({ cwd: REPO });
    const failures: string[] = [];
    let checked = 0;
    let hooked = 0;
    // Every file's config is resolved at once: one at a time, the sweep ran
    // past its timeout on a loaded machine.
    const resolved = await Promise.all(
      sourceFiles().map(async (file) =>
        (await eslint.isPathIgnored(file))
          ? undefined
          : {
              file,
              config: (await eslint.calculateConfigForFile(file)) as {
                rules?: Record<string, unknown>;
              },
            },
      ),
    );
    for (const entry of resolved) {
      if (!entry) continue;
      const { file, config } = entry;
      checked += 1;
      const hooks = matchesAny(file, REACT_HOOKS.files);
      if (hooks) hooked += 1;
      const verdict = checkSeverityFloor({
        resolved: config.rules,
        ruleNames: RULE_NAMES,
        qualifiedRules: hooks ? HOOK_RULES : [],
        where: file.slice(REPO.length),
      });
      if (!verdict.ok) failures.push(verdict.report);
    }
    expect(checked).toBeGreaterThan(20);
    expect(hooked).toBeGreaterThan(5);
    expect(failures).toEqual([]);
    // A sweep of every file the repository lints: its own budget, not the
    // project default meant for one unit.
  }, 120_000);

  it("holds every layer boundary at error, which is the same argument", () => {
    // Same severity rule for boundaries (`contracts/guides/enforcement.md`); checks
    // what the pack emits, not an adopter's own dependency-cruiser overrides.
    const below = layerBoundaries().forbidden.filter((rule) => rule.severity !== "error");
    expect(below).toEqual([]);
  });
});
