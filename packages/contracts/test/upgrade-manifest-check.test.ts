/**
 * `upgrade-manifest check` over a throwaway repository, a branch per case off
 * `base`: it refuses a range that touches what an adopter meets with no change
 * file, a rule edit that says nothing of its meaning (a rewordings line or a
 * rule_meanings entry, never both, each for an edit the range makes), an edit
 * to a change file or apply script a stable ships, and a changed canary path
 * no added change file names; a raised peer floor owes none. WF-18: a gate
 * that cannot fail is not a gate; WF-29a.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { count, releasedRepo, scratch } from "./fixture-repo.js";

const tmp = scratch("upgrade-manifest-check-");
afterAll(tmp.done);
const repo = releasedRepo(`${tmp.dir}/repo`);
repo.git("branch", "-q", "base");
const branch = (name: string): void => repo.branch(name, "base");
const check = (...args: string[]) => repo.run("check", "--base", "base", ...args);
const LIB = "packages/lib/package.json";
const CHANGES = "packages/contracts/upgrade/changes";

describe("what an adopter meets owes a change file", () => {
  it("a template, a published entry and any shipped source", () => {
    branch("workflow");
    repo.write("templates/land", "echo there\n");
    repo.commit("workflow");
    let r = check();
    expect(r.rc, "a template with no change file is refused").toBe(1);
    expect(count(r.err, /^ {2}templates\/land$/), "the refusal names the path").toBe(1);
    expect(check("--head", "HEAD").rc, "the same range by --head is refused").toBe(1);

    branch("entry");
    repo.write("packages/lib/src/index.ts", "export const a = 2;\n");
    repo.commit("entry");
    expect(check().rc, "a published entry source with no change file is refused").toBe(1);

    branch("inner");
    repo.write("packages/lib/src/inner.ts", "export const b = 1;\n");
    repo.commit("inner");
    expect(check().rc, "any shipped source of a published package with no change file is refused").toBe(1);

    branch("spec");
    repo.write("packages/lib/src/inner.test.ts", 'it("x", () => {});\n');
    repo.commit("spec");
    expect(check().rc, "a test beside the source alone passes").toBe(0);

    branch("edited");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/second.json`, '{ "steps": [ { "when": "every app", "do": "second, edited" } ] }\n');
    repo.commit("edited");
    r = check();
    expect(r.rc, "editing another landing's change file does not count as the range's own").toBe(1);
    expect(count(r.err, "adds no change file"), "and the refusal is the missing change file").toBe(1);
  });

  it("a stable's change files and apply scripts never change", () => {
    branch("stable-edit");
    repo.write(`${CHANGES}/first.json`, '{ "steps": [ { "when": "every app", "do": "first, edited" } ] }\n');
    repo.commit("stable-edit");
    let r = check();
    expect(r.rc, "editing a change file a stable release lists is refused").toBe(1);
    expect(count(r.err, "first.json: the range edits a change file stable release 7.1.0 lists"), "and names the stable").toBe(1);
    repo.write(`${CHANGES}/first.json`, `${repo.git("show", `v7.1.0:${CHANGES}/first.json`)}\n`);
    repo.git("tag", "v7.2.0-rc.1");
    repo.write(`${CHANGES}/second.json`, '{ "steps": [ { "when": "every app", "do": "second, edited" } ] }\n');
    expect(check().rc, "restored as the tag holds it, and editing one only an rc carries, passes").toBe(0);
    repo.git("tag", "-d", "v7.2.0-rc.1");
    repo.git("checkout", "-q", "--", ".");

    branch("restated");
    for (const [index, name] of ["press-guard", "adopter-ask-acceptance"].entries()) {
      const file = `${CHANGES}/${name}.json`;
      const tag = `v7.2.${String(index + 1)}`;
      const base = `restated-base-${name}`;
      const restated = readFileSync(new URL(`../upgrade/changes/${name}.json`, import.meta.url), "utf8");
      repo.write(file, '{ "steps": [ { "when": "every app", "do": "as released" } ] }\n');
      repo.commit(name);
      repo.git("tag", tag);
      repo.git("branch", "-q", base);
      repo.write(file, restated);
      expect(repo.run("check", "--base", base).rc, `${name} restated to its one allowed text passes`).toBe(0);
      repo.write(file, `${restated} `);
      r = repo.run("check", "--base", base);
      expect(count(r.err, `${name}.json: the range edits a change file stable release ${tag.slice(1)} lists`), "any other text of it is refused").toBe(1);
      repo.git("tag", "-d", tag);
      repo.git("checkout", "-q", "--", ".");
    }

    branch("apply-edit");
    repo.write("packages/contracts/upgrade/apply/stable-mark.mjs", 'console.log("mark");\n');
    repo.write(`${CHANGES}/stable-mark.json`, '{ "steps": [ { "when": "every app", "do": "Mark it.", "apply": "upgrade/apply/stable-mark.mjs" } ] }\n');
    repo.commit("stable-mark");
    repo.git("tag", "v7.2.0");
    repo.write("packages/contracts/upgrade/apply/stable-mark.mjs", 'console.log("mark, edited");\n');
    repo.commit("apply-edit");
    r = check();
    expect(r.rc, "editing an apply script a stable release runs is refused").toBe(1);
    expect(count(r.err, "packages/contracts/upgrade/apply/stable-mark.mjs: the range edits an apply script stable release 7.2.0 runs"), "and names the script").toBe(1);
    repo.git("tag", "-d", "v7.2.0");
  });

  it("--exempt dependency-bot passes pins and nothing else", () => {
    branch("exempt");
    repo.write("templates/ci.yml", "image: node:2\n");
    repo.commit("exempt-template");
    expect(check().rc, "a template pin bump with no change file is refused").toBe(1);
    expect(check("--exempt", "dependency-bot").rc, "--exempt dependency-bot still refuses a template").toBe(1);
    branch("exempt");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js" }, "dependencies": { "z": "1.0.1" } }\n');
    repo.commit("exempt");
    expect(check("--exempt", "dependency-bot").rc, "--exempt dependency-bot passes a range of pins").toBe(0);
    repo.write("templates/land", "echo there\n");
    const r = check("--exempt", "dependency-bot");
    expect(r.rc, "--exempt dependency-bot still refuses a template script").toBe(1);
    expect(count(r.err, /^ {2}templates\/land$/), "and names it").toBe(1);
    repo.git("checkout", "-q", "--", ".");
    repo.write(`${CHANGES}/bad.json`, '{ "steps": [] }\n');
    expect(check("--exempt", "dependency-bot").rc, "but still validates the change files").toBe(1);
    repo.rm(`${CHANGES}/bad.json`);

    branch("exports");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js", "./more": "./dist/more.js" } }\n');
    repo.commit("exports");
    expect(check().rc, "a moved exports field with no change file is refused").toBe(1);

    branch("pins");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js" }, "dependencies": { "z": "1.0.0" } }\n');
    repo.commit("pins");
    expect(check().rc, "a dependency pin alone passes").toBe(0);
  });

  it("a rule edit says whether its meaning changed", () => {
    repo.branch("rules-base", "base");
    const rules = (...lines: string[]): void => repo.write("contracts/t.md", `# T\n\n${lines.join("\n")}\n`);
    rules("1. `TST-01` · **One.**", "2. `TST-02` · **Two.**");
    repo.commit("rules-base");
    const sum = (text: string): string => execFileSync("cksum", { input: `${text}\n`, encoding: "utf8" }).trim().split(/\s+/).slice(0, 2).join("-");
    const line = `TST-02 ${sum("2. `TST-02` · **Two.**")} ${sum("2. `TST-02` · **Two, reworded.**")}`;
    const ruleCheck = () => repo.run("check", "--base", "rules-base");
    repo.branch("rule-edit", "rules-base");
    rules("1. `TST-01` · **One.**", "2. `TST-02` · **Two, reworded.**");
    repo.write(`${CHANGES}/rule-edit.json`, '{ "none": "fixture" }\n');
    let r = ruleCheck();
    expect(r.rc, "a rule edit that says nothing of its meaning is refused").toBe(1);
    expect(count(r.err, "edits the text of TST-02 and says of none whether its meaning changed"), "and names the rule").toBe(1);
    expect(r.err.split("\n").filter((l) => l === `    ${line}`), "and gives the rewordings line").toHaveLength(1);
    repo.write("contracts/rewordings", `# <id> <from> <to>\n${line}\n`);
    expect(ruleCheck().rc, "a rule edit with its rewordings line passes").toBe(0);
    repo.write(`${CHANGES}/rule-edit.json`, '{ "rule_meanings": [ { "rule": "TST-02", "what": "Two means more." } ] }\n');
    r = ruleCheck();
    expect(r.rc, "a rule edit declared both ways is refused").toBe(1);
    expect(count(r.err, "TST-02: the range declares both a rewording and a meaning change"), "and says so").toBe(1);
    repo.rm("contracts/rewordings");
    expect(ruleCheck().rc, "a rule edit listed in rule_meanings passes").toBe(0);
    repo.write(`${CHANGES}/rule-edit.json`, '{ "rule_meanings": [ { "rule": "TST-01", "what": "One means more." } ] }\n');
    expect(count(ruleCheck().err, "TST-01: a change file the range adds lists it in rule_meanings, and the range does not edit its text"), "a rule_meanings entry for a rule the range leaves is refused").toBe(1);
    repo.write(`${CHANGES}/rule-edit.json`, '{ "none": "fixture" }\n');
    repo.write("contracts/rewordings", `${line}\nTST-01 1-1 2-2\n`);
    expect(count(ruleCheck().err, 'the range adds "TST-01 1-1 2-2"'), "a rewordings line for no edit the range makes is refused").toBe(1);
    repo.rm("contracts/rewordings");
    rules("1. `TST-01` · **One.**", "2. `TST-02` · **Two.**", "3. `TST-03` · **Three.**");
    expect(ruleCheck().rc, "a rule the range adds owes no declaration").toBe(0);
    repo.git("checkout", "-q", "--", ".");
    repo.rm(`${CHANGES}/rule-edit.json`);
  });

  it("a change file counts once, in place, unpinned and unmoved", () => {
    branch("pinned");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/pinned.json`, '{ "release": "7.0.0", "none": "a comment" }\n');
    repo.commit("pinned");
    expect(check().rc, "an added change file pinned to an old release does not count as the range's own").toBe(1);

    branch("decoy");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/decoy/x.json`, '{ "none": "x" }\n');
    repo.commit("decoy");
    let r = check();
    expect(r.rc, "a change file in a subdirectory is refused").toBe(1);
    expect(count(r.err, "decoy: a change file sits directly in"), "and named").toBe(1);

    branch("repin");
    repo.write(`${CHANGES}/first.json`, '{ "release": "7.0.0", "steps": [ { "when": "every app", "do": "first" } ] }\n');
    repo.commit("repin");
    r = check();
    expect(r.rc, "pinning a change file already on the base is refused").toBe(1);
    expect(count(r.err, "changes its release pin (none to 7.0.0)"), "and says the pin changed").toBe(1);

    branch("renamed");
    repo.git("mv", `${CHANGES}/first.json`, `${CHANGES}/first2.json`);
    repo.write(`${CHANGES}/first2.json`, '{ "release": "7.0.0", "steps": [ { "when": "every app", "do": "first" } ] }\n');
    repo.commit("renamed");
    r = check();
    expect(r.rc, "moving a change file under a new pin is refused").toBe(1);
    expect(count(r.err, /removes or moves a change file.*first\.json/), "and names the file it drops").toBe(1);

    branch("removed");
    repo.git("rm", "-q", `${CHANGES}/first.json`);
    repo.commit("removed");
    expect(check().rc, "removing a change file is refused").toBe(1);

    branch("allowed-removal");
    repo.write(`${CHANGES}/packages-on-npm.json`, '{ "none": "x" }\n');
    repo.commit("allowed-removal");
    repo.git("branch", "-q", "-f", "base");
    repo.git("rm", "-q", `${CHANGES}/packages-on-npm.json`);
    repo.commit("allowed-removal-gone");
    r = check();
    expect(r.rc, `a removal the director let through passes: ${r.err}`).toBe(0);

    branch("renamed-released");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/check-land-speed.json`, '{ "none": "renamed" }\n');
    repo.commit("renamed-released");
    r = check();
    expect(r.rc, "a renamed released change file is not the range's own").toBe(1);
    expect(count(r.err, "adds no change file"), "and the refusal is the missing change file").toBe(1);

    branch("backfill");
    repo.write(`${CHANGES}/old.json`, '{ "release": "7.0.0", "none": "old" }\n');
    repo.commit("backfill");
    repo.git("branch", "-q", "-f", "base");
    repo.write(`${CHANGES}/old.json`, '{ "release": "7.0.0", "none": "old, edited" }\n');
    repo.commit("backfill-edit");
    r = check();
    expect(r.rc, "editing a pinned change file is refused").toBe(1);
    expect(count(r.err, "write the correction as a new change file"), "and says to write a new one").toBe(1);
    repo.git("reset", "-q", "--hard", "HEAD~2");
    repo.git("branch", "-q", "-f", "base");

    branch("handbuilt");
    repo.write("packages/contracts/upgrade/8.5.0.json", '{ "release": "8.5.0", "steps": [] }\n');
    repo.git("add", "-f", "packages/contracts/upgrade/8.5.0.json");
    repo.git("commit", "-qm", "handbuilt");
    r = check();
    expect(r.rc, "a hand-written manifest is refused").toBe(1);
    expect(count(r.err, /writes a manifest by hand.*8\.5\.0\.json/), "and named").toBe(1);

    branch("carried");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/carried.json`, '{ "none": "a comment" }\n');
    repo.commit("carried");
    expect(check().rc, "a range with its change file passes").toBe(0);

    branch("uncommitted");
    repo.write("templates/land", "echo there\n");
    repo.write(`${CHANGES}/carried.json`, '{ "none": "a comment" }\n');
    expect(check().rc, "an untracked change file in the working tree counts").toBe(0);
    repo.rm(`${CHANGES}/carried.json`);
    repo.git("checkout", "-q", "--", ".");

    branch("broken");
    repo.write(`${CHANGES}/broken.json`, '{ "steps": [] }\n');
    repo.commit("broken");
    r = check();
    expect(r.rc, "an invalid change file is refused").toBe(1);
    expect(count(r.err, "broken: steps is not a non-empty array"), "the refusal names it").toBe(1);

    branch("nobase");
    r = repo.run("check", "--base", "no-such-ref");
    expect(r.rc, "an unresolved base validates and passes").toBe(0);
    expect(count(r.out + r.err, "the range is not checked"), "and says the range is not checked").toBe(1);
  });

  it("a published package's fields, assets, doctrine, bins and stories", () => {
    branch("private");
    repo.write(LIB, '{ "name": "@x/lib", "private": true, "files": ["dist", "fonts"], "exports": { ".": "./dist/index.js" } }\n');
    repo.commit("private");
    expect(check().rc, "turning a published package private with no change file is refused").toBe(1);

    branch("public");
    repo.write("packages/new/package.json", '{ "name": "@x/new", "private": true }\n');
    repo.commit("private-new");
    repo.git("branch", "-q", "-f", "base");
    repo.write("packages/new/package.json", '{ "name": "@x/new", "exports": { ".": "./dist/index.js" } }\n');
    repo.commit("public");
    expect(check().rc, "publishing a private package with no change file is refused").toBe(1);
    repo.git("reset", "-q", "--hard", "HEAD~2");
    repo.git("branch", "-q", "-f", "base");

    branch("asset");
    repo.write("packages/lib/fonts/a.woff2", "font 2\n");
    repo.commit("asset");
    expect(check().rc, "a shipped asset under files with no change file is refused").toBe(1);

    branch("filesfield");
    repo.write(LIB, '{ "name": "@x/lib", "files": ["dist"], "exports": { ".": "./dist/index.js" } }\n');
    repo.commit("filesfield");
    expect(check().rc, "a moved files field with no change file is refused").toBe(1);

    branch("doctrine");
    repo.write("contracts/data.md", "# rule\n");
    repo.commit("doctrine");
    expect(check().rc, "a doctrine change with no change file is refused").toBe(1);

    branch("bins");
    repo.edit("packages/contracts/bin/upgrade-manifest.mjs", (text) => `${text}// more\n`);
    repo.commit("bins");
    expect(check().rc, "a shipped bin change with no change file is refused").toBe(1);

    branch("stories");
    repo.write("packages/lib/src/B.stories.tsx", "export default {};\n");
    repo.commit("example");
    expect(check().rc, "an example story beside the source passes").toBe(0);
    repo.write("packages/lib/src/stories/A.stories.tsx", "export default {};\n");
    repo.commit("stories");
    expect(check().rc, "a shipped story with no change file is refused").toBe(1);

    branch("deleted");
    repo.rm(LIB);
    const r = check();
    expect(r.rc, "a deleted published package.json in the working tree is refused").toBe(1);
    expect(count(r.err, "adds no change file"), "with the refusal, not a crash").toBe(1);
    repo.git("checkout", "-q", "--", ".");
  });

  it("a raised peer floor owes no change file; anything else about the peers does", () => {
    branch("peers");
    const lib = (peers: string, meta = '{ "y": { "optional": true } }', exports = '{ ".": "./dist/index.js" }'): void =>
      repo.write(LIB, `{ "name": "@x/lib", "files": ["dist", "fonts"], "exports": ${exports}, "peerDependencies": ${peers}, "peerDependenciesMeta": ${meta} }\n`);
    lib('{ "z": "^1.0.0", "y": "^2.0.0" }');
    repo.commit("peers-base");
    repo.git("branch", "-q", "-f", "base");
    lib('{ "z": "^1.2.0", "y": "^2.1.0" }');
    repo.commit("peers-raised");
    let r = check();
    expect(r.rc, "a raised peer floor with no change file passes").toBe(0);
    expect(count(r.out + r.err, /^ {2}packages\/lib\/package\.json z >= 1\.2\.0$/), "and names the floor publish derives a step for").toBe(1);
    lib('{ "z": "^0.9.0", "y": "^2.0.0" }');
    r = check();
    expect(r.rc, "a lowered peer floor with no change file is refused").toBe(1);
    expect(count(r.err, /^ {2}packages\/lib\/package\.json$/), "and names the manifest").toBe(1);
    expect(check("--exempt", "dependency-bot").rc, "--exempt dependency-bot still refuses a lowered peer floor").toBe(1);
    lib('{ "z": "^1.2.0" }');
    expect(check().rc, "a removed peer with no change file is refused").toBe(1);
    lib('{ "z": "^1.0.0", "y": "^2.0.0", "w": "^1.0.0" }');
    expect(check().rc, "an added peer with no change file is refused").toBe(1);
    lib('{ "z": ">=1.2.0 <1.5.0", "y": "^2.0.0" }');
    expect(check().rc, "a raised floor under a lowered ceiling with no change file is refused").toBe(1);
    lib('{ "z": "^1.2.0", "y": "^2.0.0" }', "{}");
    expect(check().rc, "a raised floor beside a peer made required is refused").toBe(1);
    lib('{ "z": "^1.2.0", "y": "^2.0.0" }', undefined, '{ ".": "./dist/index.js", "./more": "./dist/more.js" }');
    expect(check().rc, "a raised floor beside a moved exports field is refused").toBe(1);
    repo.git("checkout", "-q", "--", ".");
    repo.git("reset", "-q", "--hard", "HEAD~2");
    repo.git("branch", "-q", "-f", "base");
  });

  it("a changed canary path owes an added change file that names it", () => {
    repo.branch("canary-base", "base");
    repo.write("templates/pointer-focus.spec.ts", "spec\n");
    repo.write("templates/ui-bundle.test.ts", "test\n");
    repo.commit("canary-base");
    const canaryCheck = (base = "canary-base") => repo.run("check", "--base", base);
    const unrelated = (): void => repo.write(`${CHANGES}/unrelated.json`, '{ "none": "an unrelated change" }\n');

    repo.branch("canary-spec", "canary-base");
    repo.write("templates/pointer-focus.spec.ts", "spec changed\n");
    unrelated();
    repo.commit("canary-spec-unnamed");
    let r = canaryCheck();
    expect(r.rc, "a changed canary spec with an added change file that does not name it is refused").toBe(1);
    expect(count(r.err, "templates/pointer-focus.spec.ts"), "the refusal names the spec").toBe(1);
    repo.write(`${CHANGES}/unrelated.json`, '{ "none": "the pointer focus spec moved: templates/pointer-focus.spec.ts" }\n');
    repo.commit("canary-spec-named");
    expect(canaryCheck().rc, "the same range passes once an added change file names the spec").toBe(0);

    repo.branch("canary-template", "canary-base");
    repo.write("templates/ui-bundle.test.ts", "test changed\n");
    unrelated();
    repo.commit("canary-template-unnamed");
    r = canaryCheck();
    expect(r.rc, "a changed canary template with only an unrelated change file is refused").toBe(1);
    expect(count(r.err, "templates/ui-bundle.test.ts"), "the refusal names the template").toBe(1);

    repo.branch("canary-deleted", "canary-base");
    repo.git("rm", "-q", "templates/pointer-focus.spec.ts");
    unrelated();
    repo.commit("canary-deleted");
    r = canaryCheck();
    expect(r.rc, "a deleted canary spec that no added change file names is refused").toBe(1);
    expect(count(r.err, /^ {2}templates\/pointer-focus\.spec\.ts$/), "the refusal names the deleted spec").toBe(1);

    repo.branch("canary-new", "canary-base");
    repo.write("packages/design-system/_pointer-focus.scss", "a {}\n");
    unrelated();
    repo.commit("canary-new");
    expect(canaryCheck().rc, "a canary path added for the first time owes no change file naming it").toBe(0);

    repo.branch("canary-split-base", "canary-base");
    repo.write("packages/kernel/migrations/role-split.sql", "GRANT UPDATE (amount) ON kernel.budget_spend TO kernel_runtime;\n");
    repo.commit("canary-split-base");
    repo.branch("canary-split", "canary-split-base");
    repo.write("packages/kernel/migrations/role-split.sql", "GRANT UPDATE ON kernel.budget_spend TO kernel_runtime;\n");
    unrelated();
    repo.commit("canary-split-unnamed");
    r = canaryCheck("canary-split-base");
    expect(r.rc, "a changed role split with only an unrelated change file is refused").toBe(1);
    expect(count(r.err, /^ {2}packages\/kernel\/migrations\/role-split\.sql$/), "the refusal names the role split").toBe(1);
    repo.write(`${CHANGES}/unrelated.json`, '{ "none": "the kernel role split changed: packages/kernel/migrations/role-split.sql" }\n');
    repo.commit("canary-split-named");
    expect(canaryCheck("canary-split-base").rc, "the same range passes once an added change file names the role split").toBe(0);

    repo.branch("canary-grants-base", "canary-base");
    mkdirSync(repo.path("packages/runtime-pg/src"), { recursive: true });
    repo.write("packages/runtime-pg/src/grants.ts", 'export const spend = "GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO desk_runtime";\n');
    repo.commit("canary-grants-base");
    repo.branch("canary-grants", "canary-grants-base");
    repo.write("packages/runtime-pg/src/grants.ts", 'export const spend = "GRANT UPDATE ON TABLE runtime.budget_spend TO desk_runtime";\n');
    unrelated();
    repo.commit("canary-grants-unnamed");
    r = canaryCheck("canary-grants-base");
    expect(r.rc, "changed control-table grants with only an unrelated change file are refused").toBe(1);
    expect(count(r.err, /^ {2}packages\/runtime-pg\/src\/grants\.ts$/), "the refusal names the grants").toBe(1);
  });
});
