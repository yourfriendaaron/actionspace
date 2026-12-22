/**
 * Warn first (`WF-19a`): an id a `goes_red` entry of kind `lint-rule` or
 * `conformance` lists may sit at warn while the installed version is below its
 * `error`; every other id, and any id at or above `error`, still fails.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkLintConfig } from "../src/bypass.js";
import plugin, { reactHooksConfig, recommendedConfig } from "../src/eslint/index.js";
import { checkRepository, readRepository, readWarnFirst } from "../src/index.js";
import { checkSeverityFloor, warnFirstExempt, warnFirstIds } from "../src/severity.js";
import type { WarnFirstManifest } from "../src/severity.js";

const EXEMPT = [{ id: "actionspace/no-raw-env", error: "10.0.0" }];
const RESOLVED = { "actionspace/no-raw-env": "warn", "actionspace/other-rule": "error" };
const NAMES = ["no-raw-env", "other-rule"];

describe("checkSeverityFloor with exempt ids", () => {
  it("accepts warn for the exempt id below its error", () => {
    const verdict = checkSeverityFloor({ resolved: RESOLVED, ruleNames: NAMES, installed: "9.4.0", exempt: EXEMPT });
    expect(verdict.ok).toBe(true);
  });

  it("refuses warn for any other id", () => {
    const verdict = checkSeverityFloor({
      resolved: { ...RESOLVED, "actionspace/other-rule": "warn" },
      ruleNames: NAMES,
      installed: "9.4.0",
      exempt: EXEMPT,
    });
    expect(verdict.findings.map((f) => f.rule)).toEqual(["actionspace/other-rule"]);
  });

  it("refuses warn at and above the entry's error", () => {
    for (const installed of ["10.0.0", "10.2.1", "11.0.0"]) {
      const verdict = checkSeverityFloor({ resolved: RESOLVED, ruleNames: NAMES, installed, exempt: EXEMPT });
      expect(verdict.findings.map((f) => f.rule)).toEqual(["actionspace/no-raw-env"]);
    }
  });

  it("still refuses off and an absent entry for the exempt id, and warn when installed is not given", () => {
    const off = checkSeverityFloor({ resolved: { ...RESOLVED, "actionspace/no-raw-env": "off" }, ruleNames: NAMES, installed: "9.4.0", exempt: EXEMPT });
    const absent = checkSeverityFloor({ resolved: { "actionspace/other-rule": "error" }, ruleNames: NAMES, installed: "9.4.0", exempt: EXEMPT });
    const unversioned = checkSeverityFloor({ resolved: RESOLVED, ruleNames: NAMES, exempt: EXEMPT });
    expect(off.findings[0]?.kind).toBe("below_error");
    expect(absent.findings[0]?.kind).toBe("not_configured");
    expect(unversioned.ok).toBe(false);
  });
});

describe("the exempt list a caller reads from manifests", () => {
  it("takes lint-rule and conformance entries only, with error defaulting to the next major", () => {
    const exempt = warnFirstExempt([
      {
        release: "9.3.0",
        goes_red: [
          { id: "actionspace/a", kind: "lint-rule" },
          { id: "checkB", kind: "conformance", error: "9.5.0" },
          { id: "c", kind: "check-docs" },
          { id: "d", kind: "script" },
        ],
      },
      { release: "9.4.0" },
    ]);
    expect(exempt).toEqual([
      { id: "actionspace/a", error: "10.0.0" },
      { id: "checkB", error: "9.5.0" },
    ]);
    expect([...warnFirstIds("9.9.0", exempt)]).toEqual(["actionspace/a"]);
  });
});

describe("an id that held at error before a goes_red entry named it", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const changes = "packages/contracts/upgrade/changes";

  it("is never exempt, so its older cases still fail an adopter", () => {
    const released = JSON.parse(readFileSync(join(root, changes, "conformance-one-model.json"), "utf8")) as Pick<WarnFirstManifest, "goes_red">;
    const rows = JSON.parse(readFileSync(join(root, changes, "fault-injection-row-parts.json"), "utf8")) as Pick<WarnFirstManifest, "goes_red">;
    const exempt = warnFirstExempt([{ release: "11.40.0", goes_red: [...(released.goes_red ?? []), ...(rows.goes_red ?? [])] }]);
    expect(exempt.map((entry) => entry.id).sort()).toEqual(["checkAgentReadSet", "checkDisclosureLabel", "checkMoneyMovement"]);
  });

  it("is named by no change file the newest release does not hold (WF-19a)", () => {
    const [tag] = git("tag", "--list", "v*", "--merged", "HEAD", "--sort=-v:refname").split("\n").filter((name) => /^v\d+\.\d+\.\d+$/.test(name));
    expect(tag, "no release tag is reachable: fetch the tags").toBeDefined();
    const released = new Set(git("ls-tree", "--name-only", `${tag ?? ""}:${changes}`).split("\n"));
    const held = git("grep", "-h", "-o", "-E", '"(actionspace/)?[A-Za-z][A-Za-z0-9-]*"', tag ?? "", "--", "packages/conformance/src").split("\n").map((quoted) => quoted.slice(1, -1));
    const known = new Set(held);
    expect(known.has("checkRoleSplit") && known.has("no-raw-env")).toBe(true);
    const repeated = readdirSync(join(root, changes))
      .filter((name) => name.endsWith(".json") && !released.has(name))
      .flatMap((name) => {
        const { goes_red = [] } = JSON.parse(readFileSync(join(root, changes, name), "utf8")) as Pick<WarnFirstManifest, "goes_red">;
        return goes_red
          .filter((entry) => (entry.kind === "lint-rule" || entry.kind === "conformance") && known.has(entry.id.replace(/^actionspace\//, "")))
          .map((entry) => `${name}: ${entry.id} is an id ${tag ?? ""} already holds at error; give the wider scope an id of its own`);
      });
    expect(repeated).toEqual([]);
  });
});

describe("the lint-config demotion finding", () => {
  const base = "export default [];\n";
  const head = 'export default [\n  { rules: { "actionspace/no-raw-env": "warn", "actionspace/other-rule": "warn" } },\n];\n';
  const files = [{ path: "eslint.config.js", base, head }];

  it("skips an exempt id and still reports the others", () => {
    const verdict = checkLintConfig(files, new Set(["actionspace/no-raw-env"]));
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]?.message).toContain("actionspace/other-rule is set to warn");
  });

  it("reports both with no exempt ids, and off even for an exempt id", () => {
    expect(checkLintConfig(files).findings).toHaveLength(2);
    const off = [{ path: "eslint.config.js", base, head: 'export default [{ rules: { "actionspace/no-raw-env": "off" } }];\n' }];
    expect(checkLintConfig(off, new Set(["actionspace/no-raw-env"])).findings).toHaveLength(1);
  });
});

describe("a conformance check whose id is exempt", () => {
  const tree = () => readRepository(fileURLToPath(new URL("./fixtures/repository/failing/", import.meta.url)));

  it("reports its findings as warnings and does not fail the run", async () => {
    const plain = await checkRepository(tree(), { today: "2026-10-11" });
    const own = plain.findings.filter((f) => f.check === "checkRepository");
    expect(own.length).toBeGreaterThan(0);

    const warned = await checkRepository(tree(), {
      today: "2026-10-11",
      warnFirst: { installed: "9.4.0", exempt: [{ id: "checkRepository", error: "10.0.0" }] },
    });
    expect(warned.warnings.map((f) => f.message)).toEqual(own.map((f) => f.message));
    expect(warned.findings.some((f) => f.check === "checkRepository")).toBe(false);
    expect(warned.findings).toHaveLength(plain.findings.length - own.length);
    expect(warned.report).toContain("warning: ");
  });

  it("fails again once the installed version reaches its error", async () => {
    const verdict = await checkRepository(tree(), {
      today: "2026-10-11",
      warnFirst: { installed: "10.0.0", exempt: [{ id: "checkRepository", error: "10.0.0" }] },
    });
    expect(verdict.warnings).toEqual([]);
    expect(verdict.findings.some((f) => f.check === "checkRepository")).toBe(true);
  });
});

describe("the pack reads warn-first from the installed contracts", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  /** An adopter tree whose installed contracts package is `version` and ships `manifests` (none when absent). */
  function adopter(version: string, manifests?: Record<string, unknown>): string {
    const root = mkdtempSync(join(tmpdir(), "warn-first-"));
    roots.push(root);
    const contracts = join(root, "node_modules/@yourfriendaaron/contracts");
    mkdirSync(join(contracts, "upgrade"), { recursive: true });
    writeFileSync(join(contracts, "package.json"), JSON.stringify({ name: "@yourfriendaaron/contracts", version }));
    for (const [name, manifest] of Object.entries(manifests ?? {})) writeFileSync(join(contracts, "upgrade", name), JSON.stringify(manifest));
    return root;
  }
  const MANIFEST = {
    "9.3.0.json": {
      release: "9.3.0",
      goes_red: [{ id: "actionspace/no-raw-env", kind: "lint-rule", what: "w", silencer: "s" }],
    },
  };
  const rulesOf = (config: Record<string, unknown>): Record<string, unknown> => config["rules"] as Record<string, unknown>;

  it("ships the new rule at warn below its error, and the adopter's verdict is ok", () => {
    const warnFirst = readWarnFirst(adopter("9.3.0", MANIFEST));
    expect(warnFirst).toEqual({ installed: "9.3.0", exempt: [{ id: "actionspace/no-raw-env", error: "10.0.0" }] });
    const rules = rulesOf(recommendedConfig(warnFirst));
    expect(rules["actionspace/no-raw-env"]).toBe("warn");
    expect(rules["actionspace/no-hand-mounted-surface"]).toBe("error");
    const verdict = checkSeverityFloor({ resolved: rules, ruleNames: Object.keys(plugin.rules), ...warnFirst });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("ships it at error once the installed version reaches its error", () => {
    const warnFirst = readWarnFirst(adopter("10.0.0", MANIFEST));
    expect(rulesOf(recommendedConfig(warnFirst))["actionspace/no-raw-env"]).toBe("error");
  });

  it("reads a bare lint-rule id as the pack's own rule", () => {
    const warnFirst = readWarnFirst(adopter("9.3.0", { "9.3.0.json": { release: "9.3.0", goes_red: [{ id: "no-raw-env", kind: "lint-rule" }] } }));
    expect(rulesOf(recommendedConfig(warnFirst))["actionspace/no-raw-env"]).toBe("warn");
  });

  it("keeps error with no manifests, no contracts package or an unreadable manifest", () => {
    const none = mkdtempSync(join(tmpdir(), "warn-first-none-"));
    roots.push(none);
    for (const warnFirst of [
      readWarnFirst(adopter("9.3.0")),
      readWarnFirst(none),
      readWarnFirst(adopter("9.3.0", { "9.3.0.json": "not an object" })),
    ]) {
      expect(Object.values(rulesOf(recommendedConfig(warnFirst))).every((severity) => severity === "error")).toBe(true);
    }
  });

  it("holds a react-hooks rule a manifest lists at warn below its error", () => {
    const warnFirst = readWarnFirst(adopter("9.3.0", { "9.3.0.json": { release: "9.3.0", goes_red: [{ id: "react-hooks/exhaustive-deps", kind: "lint-rule" }] } }));
    const rules = rulesOf(reactHooksConfig(undefined, warnFirst));
    expect(rules["react-hooks/exhaustive-deps"]).toBe("warn");
    expect(rules["react-hooks/rules-of-hooks"]).toBe("error");
  });

  it("reads a candidate pack as its newest release, and none without one", () => {
    const candidate = readWarnFirst(
      adopter("0.0.0+candidate.abc", {
        "3.11.0.json": { release: "3.11.0", goes_red: [{ id: "checkOld", kind: "conformance", error: "3.12.0" }] },
        "9.4.0.json": { release: "9.4.0", goes_red: [{ id: "checkNew", kind: "conformance", warn: "9.4.0", error: "10.0.0" }] },
      }),
    );
    expect(candidate?.installed).toBe("9.4.0");
    expect([...(candidate?.exempt ?? [])].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "checkNew", error: "10.0.0" },
      { id: "checkOld", error: "3.12.0" },
    ]);
    // At the release the candidate is, only the 9.4.0 entry is below its error.
    expect([...warnFirstIds(candidate?.installed, candidate?.exempt)]).toEqual(["checkNew"]);
    // A candidate pack whose upgrade/ holds no manifest names no release:
    // undefined, so every rule stays at error.
    expect(readWarnFirst(adopter("0.0.0+candidate.abc"))).toBeUndefined();
  });

  it("fails strict when upgrade/ cannot be read, so nothing is exempt", () => {
    const root = mkdtempSync(join(tmpdir(), "warn-first-unreadable-"));
    roots.push(root);
    const contracts = join(root, "node_modules/@yourfriendaaron/contracts");
    mkdirSync(contracts, { recursive: true });
    writeFileSync(join(contracts, "package.json"), JSON.stringify({ name: "@yourfriendaaron/contracts", version: "9.3.0" }));
    writeFileSync(join(contracts, "upgrade"), "a file where the manifests directory belongs");
    expect(readWarnFirst(root)).toBeUndefined();
  });
});
