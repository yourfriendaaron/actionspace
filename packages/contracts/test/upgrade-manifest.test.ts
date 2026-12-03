/**
 * The upgrade manifest every release ships (`ADOPTION.md` "Moving up: staying
 * current"): one change file per landing under `upgrade/changes/`, each
 * section in the shape adopters read by machine, assembled at publish into
 * `upgrade/<version>.json`. Every check a `goes_red` entry names exists here.
 * The git half (a release from its tag, the range check) is
 * upgrade-manifest-check.test.ts and upgrade-manifest-build.test.ts.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { rules } from "../../conformance/src/eslint/index.js";
import { CHECKS } from "../../conformance/src/checks.js";
import { assemble, BACKFILLED, droppedPeerMajors, peerMoves, peerRange, peerStep, render, SECTIONS, validateChange } from "../bin/upgrade-manifest.mjs";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(PACKAGE, "..", "..");
const DIR = join(PACKAGE, "upgrade", "changes");

interface GoesRed {
  id: string;
  kind: string;
  warn?: string;
  error?: string;
}

const changes = readdirSync(DIR)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => ({
    slug: file.slice(0, -".json".length),
    file: join(DIR, file),
    change: JSON.parse(readFileSync(join(DIR, file), "utf8")) as Record<string, unknown>,
  }));

describe("the change files", () => {
  it("ships the 7.0 manifest, so a move from 6.0 reads one", () => {
    const seven = changes.find(({ slug }) => slug === "7.0-pool-kit-screens");
    expect(seven?.change.release).toBe("7.0.0");
  });

  it("names every backfilled release where show says what it covers", () => {
    const pinned = [...new Set(changes.map(({ change }) => change.release).filter((release): release is string => typeof release === "string"))];
    expect(pinned.sort()).toEqual([...BACKFILLED].sort());
  });

  it("ships upgrade/ and the upgrade-manifest bin in the contracts package", () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { files: string[]; bin: Record<string, string> };
    expect(manifest.files).toContain("upgrade");
    expect(manifest.bin["upgrade-manifest"]).toBe("./bin/upgrade-manifest.mjs");
  });

  for (const { slug, change } of changes) {
    describe(slug, () => {
      it("holds the documented shape", () => {
        expect(validateChange(slug, change)).toEqual([]);
      });

      it("names checks this repository has", () => {
        // A check a later change file removes stays named in the release that added it.
        const removed = changes.flatMap(({ change: later }) =>
          ((later.exports ?? []) as { name: string; change: string }[]).filter((e) => e.change === "removed").flatMap((e) => e.name.split(/[\s,()]+/)),
        );
        const names = new Set([...CHECKS.map((check) => check.name), ...removed]);
        for (const entry of (change.goes_red ?? []) as GoesRed[]) {
          if (entry.kind === "lint-rule") expect(Object.keys(rules), entry.id).toContain(entry.id);
          if (entry.kind === "conformance") {
            expect(names.has(entry.id) || existsSync(join(REPO, "templates", `${entry.id}.test.ts`)), entry.id).toBe(true);
          }
          // A `script` entry names a workflow template a release before 10.0.0
          // shipped; no release ships one now, so it names nothing in the tree.
          if (entry.kind === "check-docs") expect(readFileSync(join(REPO, "packages", "contracts", "bin", "check-docs.mjs"), "utf8"), entry.id).toContain(entry.id);
        }
      });

      it("names a plain version for each error it sets", () => {
        // An entry may leave error out; assemble then supplies its kind's
        // default, which upgrade-manifest-build.test.ts holds.
        for (const entry of (change.goes_red ?? []) as GoesRed[]) {
          if (entry.error !== undefined) expect(entry.error, entry.id).toMatch(/^\d+\.\d+\.\d+$/);
        }
      });
    });
  }
});

describe("validateChange", () => {
  it("refuses an unknown section, an empty one, a missing field and an unknown field", () => {
    expect(validateChange("x", { recipes: [{ what: "a" }] })).toEqual(['x: unknown section "recipes"']);
    expect(validateChange("x", { steps: [] })).toEqual(["x: steps is not a non-empty array"]);
    expect(validateChange("x", { steps: [{ when: "every app" }] })).toEqual(["x: steps[0] lacks do"]);
    expect(validateChange("x", { traps: [{ what: "a", why: "b" }] })).toEqual(['x: traps[0] has unknown field "why"']);
  });

  it("refuses a rule_meanings entry whose rule is not a rule id", () => {
    expect(validateChange("x", { rule_meanings: [{ rule: "API-02", what: "a" }] })).toEqual([]);
    expect(validateChange("x", { rule_meanings: [{ rule: "API-2", what: "a" }] })).toEqual(['x: rule_meanings[0] rule "API-2" is not a rule id']);
  });

  it("refuses a file that says nothing, and none beside a section", () => {
    expect(validateChange("x", {})).toEqual(["x: no section and no none"]);
    expect(validateChange("x", { none: "internal", traps: [{ what: "a" }] })).toEqual(["x: none sits beside sections"]);
    expect(validateChange("x", { none: " " })).toEqual(["x: none gives no reason"]);
    expect(validateChange("x", { none: "a test-only refactor" })).toEqual([]);
  });

  it("refuses a goes_red kind, an export change and a release outside their sets", () => {
    expect(validateChange("x", { goes_red: [{ id: "a", kind: "rumour", what: "b", silencer: "c" }] })).toEqual([
      'x: goes_red[0] kind "rumour" is not one of lint-rule, conformance, check-docs, script',
    ]);
    expect(validateChange("x", { exports: [{ package: "p", name: "n", change: "renamed" }] })).toEqual([
      'x: exports[0] change "renamed" is not one of added, removed, changed',
    ]);
    expect(validateChange("x", { release: "7.1.0", none: "a" })).toEqual([
      'x: release "7.1.0" is not a backfilled release (3.0.0, 3.11.0, 3.18.0, 3.19.0, 3.21.0, 4.0.0, 5.0.0, 6.0.0, 7.0.0); a new change file carries no pin',
    ]);
  });
});

describe("assemble and render", () => {
  // Outside any repository, an unpinned file has no adding commit, so it is
  // the version being built.
  const root = "/";
  const built = assemble(
    [
      { slug: "old", file: "/nowhere/old.json", change: { release: "7.0.0", steps: [{ when: "every app", do: "Add the lint config." }] } },
      { slug: "new", file: "/nowhere/new.json", change: { goes_red: [{ id: "a-rule", kind: "lint-rule", what: "Refuses x.", silencer: "Allow it." }] } },
      { slug: "quiet", file: "/nowhere/quiet.json", change: { none: "a test-only refactor" } },
    ],
    "7.3.0",
    root,
  );

  it("files a pinned change under its release and the rest under the version built", () => {
    expect([...built.keys()]).toEqual(["7.0.0", "7.3.0"]);
    expect(built.get("7.0.0")?.changes).toEqual(["old"]);
    expect(built.get("7.3.0")?.changes).toEqual(["new", "quiet"]);
  });

  it("carries every section, and warns a new lint rule from its release until the next major", () => {
    const manifest = built.get("7.3.0")!;
    expect(Object.keys(manifest).sort()).toEqual(["changes", "release", ...Object.keys(SECTIONS)].sort());
    expect(manifest.goes_red).toEqual([{ id: "a-rule", kind: "lint-rule", what: "Refuses x.", silencer: "Allow it.", warn: "7.3.0", error: "8.0.0" }]);
  });

  it("always writes the version built, and renders a quiet release as nothing to do", () => {
    const quiet = assemble([], "7.4.0", root);
    expect([...quiet.keys()]).toEqual(["7.4.0"]);
    expect(render(quiet.get("7.4.0")!)).toContain("Nothing an adopter does");
    expect(render(built.get("7.0.0")!)).toContain("- **every app:** Add the lint config.");
  });

  it("renders a meaning change under its rule", () => {
    const meant = assemble([{ slug: "m", file: "/nowhere/m.json", change: { rule_meanings: [{ rule: "API-02", what: "The registry now also names x." }] } }], "7.5.0", root);
    expect(render(meant.get("7.5.0")!)).toContain("## Rule meanings\n\n- `API-02`: The registry now also names x.");
  });

  it("ends a release's steps with those derived for it, and writes a release only derived steps name", () => {
    const step = { when: "an adopter that installs @x/lib", do: "Move z to >= 1.2.0." };
    const old = { slug: "old", file: "/nowhere/old.json", change: { release: "7.0.0", steps: [{ when: "every app", do: "Add the lint config." }] } };
    const derived = assemble([old], "7.3.0", root, new Map([["7.0.0", [step]], ["7.2.0", [step]]]));
    expect([...derived.keys()]).toEqual(["7.0.0", "7.2.0", "7.3.0"]);
    expect(derived.get("7.0.0")?.steps).toEqual([{ when: "every app", do: "Add the lint config." }, step]);
    expect(derived.get("7.2.0")?.changes).toEqual([]);
  });
});

describe("peer floors", () => {
  it("reads a range's floor and ceiling across its alternatives", () => {
    expect(peerRange("^4")).toEqual({ floor: "4.0.0", ceiling: "5.0.0" });
    expect(peerRange("^4.6.7")).toEqual({ floor: "4.6.7", ceiling: "5.0.0" });
    expect(peerRange("^0.31.10")).toEqual({ floor: "0.31.10", ceiling: "0.32.0" });
    expect(peerRange("~1.2.3")).toEqual({ floor: "1.2.3", ceiling: "1.3.0" });
    expect(peerRange("^5.9 || ^6.0")).toEqual({ floor: "5.9.0", ceiling: "7.0.0" });
    expect(peerRange(">=1.2.0 <1.5.0")).toEqual({ floor: "1.2.0", ceiling: "1.5.0" });
    expect(peerRange(">=2.0.0")).toEqual({ floor: "2.0.0", ceiling: null });
    expect(peerRange("1.2.3")).toEqual({ floor: "1.2.3", ceiling: "1.2.4" });
    expect(peerRange("*")).toEqual({ floor: "0.0.0", ceiling: null });
    expect(peerRange("workspace:^")).toBeNull();
    expect(peerRange("^1.0.0-rc.1")).toBeNull();
  });

  it("counts a floor raised with no ceiling lowered as raised, and anything else as another move", () => {
    const meta = { peerDependenciesMeta: { y: { optional: true } } };
    expect(peerMoves({ peerDependencies: { z: "^4", y: "^1" }, ...meta }, { peerDependencies: { z: "^4.6.7", y: "^2.0.0" }, ...meta })).toEqual({
      raised: [
        { peer: "z", range: "^4.6.7", floor: "4.6.7", optional: false },
        { peer: "y", range: "^2.0.0", floor: "2.0.0", optional: true },
      ],
      other: false,
    });
    expect(peerMoves({ peerDependencies: { typescript: "^5.9 || ^6.0" } }, { peerDependencies: { typescript: "^6.0.3" } }).other).toBe(false);
    expect(peerMoves({ peerDependencies: { z: "^4.6.7" } }, { peerDependencies: { z: "^4" } }).other).toBe(true);
    expect(peerMoves({ peerDependencies: { z: "^4" } }, { peerDependencies: { z: ">=4.2.0 <4.5.0" } }).other).toBe(true);
    expect(peerMoves({ peerDependencies: { z: "^4" } }, { peerDependencies: {} }).other).toBe(true);
    expect(peerMoves({ peerDependencies: {} }, { peerDependencies: { z: "^4" } }).other).toBe(true);
    expect(peerMoves({ peerDependencies: { z: "^4" }, ...meta }, { peerDependencies: { z: "^4" } }).other).toBe(true);
    expect(peerMoves({ peerDependencies: { z: "workspace:^" } }, { peerDependencies: { z: "workspace:*" } }).other).toBe(true);
  });

  it("names the majors a narrowed range drops, which the semver gate counts as a break", () => {
    expect(droppedPeerMajors("^5.9 || ^6.0", "^6.0.3")).toEqual(["5"]);
    expect(droppedPeerMajors("^4", "^5.0.0")).toEqual(["4"]);
    expect(droppedPeerMajors(">=4.0.0", "^4.6.7")).toEqual(["5 and above"]);
    expect(droppedPeerMajors("^4 || ^5 || ^6", "^4 || ^6")).toEqual(["5"]);
  });

  it("reads a range with a huge major at once, naming a long run of dropped majors as one span", () => {
    // real time: a range walked one major at a time (10^8 majors) takes minutes; a 10 s bound tells it from a span read at once on a loaded machine.
    const started = Date.now();
    expect(droppedPeerMajors(">=1.0.0", ">=99999999.0.0")).toEqual(["1 to 99999998"]);
    expect(droppedPeerMajors(">=99999999.0.0", "^99999999.0.0")).toEqual(["100000000 and above"]);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("drops no major when a floor rises within its major, or the range widens", () => {
    expect(droppedPeerMajors("^4", "^4.6.7")).toEqual([]);
    expect(droppedPeerMajors("^5.9 || ^6.0", "^5.9.3 || ^6.0.3")).toEqual([]);
    expect(droppedPeerMajors("^1.115.0", "^1.119.0")).toEqual([]);
    expect(droppedPeerMajors("^4", "^4 || ^5")).toEqual([]);
    expect(droppedPeerMajors(">=1.2.0 <2.0.0", "^1.5.0")).toEqual([]);
    expect(droppedPeerMajors("workspace:^", "workspace:^")).toEqual([]);
  });

  it("words a raised floor as the adopter's step", () => {
    expect(peerStep("@x/lib", { peer: "z", range: "^4.6.7", floor: "4.6.7", optional: false })).toEqual({
      when: "an adopter that installs @x/lib",
      do: "Move z to >= 4.6.7: @x/lib's peer range for it is now ^4.6.7, the z actionspace tests on.",
    });
    expect(peerStep("@x/lib", { peer: "y", range: "^2.0.0", floor: "2.0.0", optional: true }).do).toMatch(/^If it installs y, move it to >= 2\.0\.0:/);
  });
});

describe("ADOPTION.md", () => {
  it("points at the manifests and carries no per-version bullets in Moving up", () => {
    const text = readFileSync(join(REPO, "ADOPTION.md"), "utf8");
    const section = text.slice(text.indexOf("## Moving up: staying current"));
    expect(section).toContain("upgrade-manifest show");
    expect(section).not.toMatch(/\(\d+\.\d+\)|\*\*\d+\.\d+\*\*/);
    expect(section).not.toContain("goes-red/");
  });
});
