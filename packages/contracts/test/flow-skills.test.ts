/**
 * The flow skills as a set: the nine stages exist, each fits the size rule (a
 * cap on each body, the unit a harness loads; the fixed set of twelve bounds the tree), says
 * when it is skipped and ends by naming a stage that exists, and the session
 * brief names all nine; the utilities and adopt sit beside them, every one linked and portable. Binds to names and structure, never to wording,
 * except the commands flow-ship runs unasked (its candidate's canary run and its stage), the words its push, its deploy and its
 * stage for a silent asker wait for, the clauses that keep adopter text out of the package, and the
 * walk tag and browser driver flow-verify names. One test reads the whole tracked tree for the name of a pass skill.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const SKILLS = join(ROOT, "templates/skills");
const FLOW = ["engage", "prototype", "shape", "slice", "build", "review", "verify", "ship", "close"].map(
  (stage) => `flow-${stage}`,
);
const UTILITIES = ["capability", "new-app"];
/** Linked like the stages and fired by the director's words: the release bump. */
const ADOPT = "adopt";
/** Words in one skill's body, the text a harness loads when the skill runs: a stage, and a utility's runsheet. */

const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const read = (skill: string): string => readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");

function parse(skill: string) {
  const text = read(skill);
  const [, front = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
  const sections = body.split(/^## /m).slice(1);
  return {
    text,
    body,
    front,
    name: /^name: (.+)$/m.exec(front)?.[1],
    description: /^description: "(.*)"$/m.exec(front)?.[1] ?? "",
    headings: sections.map((section) => section.split("\n", 1)[0] ?? ""),
    last: sections.at(-1) ?? "",
  };
}

describe("the flow skills", () => {
  it("are the nine stages beside the two utilities and adopt, and nothing else", () => {
    const dirs = readdirSync(SKILLS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(dirs.sort()).toEqual([...FLOW, ...UTILITIES, ADOPT].sort());
  });

  it("adopt fits a stage's size rule, fires on the bump's words, reads the installed manifest and commits before the tiers", () => {
    const { body, name, description, headings, last } = parse(ADOPT);
    expect(name).toBe(ADOPT);
    expect(words(description)).toBeLessThanOrEqual(90);
    for (const phrase of ["adopt actionspace", "actionspace updated", "get us to <version>"]) expect(description).toContain(phrase);
    expect(headings).toContain("Skip when");
    expect(headings.at(-1)).toBe("Next");
    const next = [...last.matchAll(/flow-[a-z]+/g)].map((match) => match[0]);
    expect(next.length).toBeGreaterThan(0);
    for (const other of next) expect(FLOW).toContain(other);
    expect(body).toContain("upgrade-manifest show --from");
  });

  it("the skills README links adopt and the utilities with the stages, and none asks to be adapted on install", () => {
    const readme = readFileSync(join(SKILLS, "README.md"), "utf8");
    for (const skill of [ADOPT, ...UTILITIES]) expect(readme).toContain(`"$t"/${skill}`);
    expect(readme).not.toMatch(/\bcp\b/);
    for (const skill of UTILITIES) expect(parse(skill).headings).not.toContain("On install");
  });

  it.each(FLOW)("%s fits the size rule, says when it is skipped and ends by naming the next stage", (skill) => {
    const { front, name, description, headings, last } = parse(skill);
    expect(name).toBe(skill);
    expect(front.split("\n")).toHaveLength(2);
    expect(front).not.toContain("disable-model-invocation");
    expect(words(description)).toBeLessThanOrEqual(90);
    expect(headings).toContain("Skip when");
    expect(headings.at(-1)).toBe("Next");
    const named = [...last.matchAll(/flow-[a-z]+/g)].map((match) => match[0]).filter((other) => other !== skill);
    expect(named.length).toBeGreaterThan(0);
    for (const other of named) expect(FLOW).toContain(other);
  });

  it("flow-verify sends a failed item to flow-build, and flow-close holds the retro", () => {
    expect(parse("flow-verify").last).toContain("flow-build");
    expect(parse("flow-close").headings.some((heading) => heading.includes("Retro"))).toBe(true);
  });

  it("flow-verify runs the @walk tests and names playwright-cli as the hand driver, and no skill lists its commands or names a pass skill", () => {
    for (const named of ["`@walk`", "`playwright-cli`"]) expect(parse("flow-verify").body).toContain(named);
    for (const skill of [...FLOW, ...UTILITIES]) {
      const { text } = parse(skill);
      // The pass is a stage, with no skill of its own. Joined here so the name occurs nowhere in the tree.
      expect(text).not.toContain(["production", "pass"].join("-"));
      // The driver's own command names, as a list of allowed or forbidden ones would spell them.
      expect(text).not.toMatch(/\b(?:tab-list|tab-select|state-save|state-load|run-code)\b/);
    }
  });

  it("flow-ship stages by default, and pushes and deploys only on the director's word", () => {
    const { body, headings } = parse("flow-ship");
    const section = (heading: string): string =>
      body
        .split(/^## /m)
        .slice(1)
        .find((text) => text.startsWith(`${heading}\n`))
        ?.slice(heading.length) ?? "";
    expect(headings.slice(1, 5)).toEqual(["Candidate", "Stage", "Ship", "Deploy"]);

    // The asker tries the canary's kept packs before the merge, and that needs neither word.
    const candidate = section("Candidate");
    expect(candidate).toContain("node scripts/canary.mjs --keep");
    expect(candidate).not.toMatch(/gh pr|git push/);
    expect(parse(ADOPT).headings).toContain("Candidate packs");
    // No adopter text enters the package, the package side reads adopter files only when the ask offers them, and
    // the asker's reply carries no code of its own.
    const scope = readFileSync(join(ROOT, "contracts/scope.md"), "utf8");
    expect(scope).toMatch(/no adopter text enters\s+the package/);
    expect(scope).toMatch(/An ask whose code can\s+be shared may also name/);
    expect(scope).toMatch(/says its code is private carries only the list, and the package\s+side reads nothing/);
    expect(read(ADOPT)).toMatch(/No test code, file\s+contents or quoted strings/);

    const stage = section("Stage");
    expect(stage.split("\n").find(Boolean)).toContain("Without being asked");
    // Staging work for an adopter's ask waits for the asker's holds, the recorded skip, or for a silent asker the
    // director's word.
    expect(stage).toContain('"holds"');
    expect(stage).toContain('"no candidate ran"');
    expect(stage).toMatch(/stayed silent after the ping, the director's word/);

    const ship = section("Ship");
    expect(ship.split("\n").find(Boolean)).toBe('On "ship it"; once given in a conversation it covers each later landing in');
    expect(ship).toContain("gh pr merge --auto");
    expect(ship).not.toMatch(/\bdeploy/i);

    const deploy = section("Deploy");
    expect(deploy.split("\n").find(Boolean)).toBe('Only on "deploy it", for this work alone.');
    expect(deploy).toMatch(/unshipped work is\s+not in it/);
  });

  it("no tracked file outside the decision records and the beads names a pass skill", () => {
    const name = ["production", "pass"].join("-");
    const tracked = execFileSync("git", ["ls-files", "-z", "--", ".", ":!docs/adr", ":!.beads"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
    const naming = tracked.filter((file) => {
      try {
        return readFileSync(join(ROOT, file), "utf8").toLowerCase().includes(name);
      } catch {
        return false;
      }
    });
    expect(naming).toEqual([]);
  });

  it("the session brief names every stage, so none waits on a description match", () => {
    const prime = readFileSync(join(ROOT, "templates/beads/PRIME.md"), "utf8");
    for (const skill of FLOW) expect(prime).toContain(`\`${skill}\``);
  });
});
