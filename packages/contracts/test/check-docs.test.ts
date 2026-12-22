/**
 * check-docs in an adopting tree (no contracts/ of its own): citations resolve
 * against the shipped doctrine, staged as bin/ beside a one-contract contracts/.
 * The routing it derives from the contract headers, in both tree shapes. And
 * the one citation convention: no position, no restatement. And the paths an
 * adopter exempts from the position check as finished evidence. And the work
 * files no tree keeps (`PLAN-01a`). And the scope of the restatement finding
 * in a git checkout: the lines a change touched and the rules it rewords.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const BIN = resolve(import.meta.dirname, "../bin/check-docs.mjs");
const CONTRACT = [
  "# Data",
  "",
  "> Tier 1 contract · Status: stable",
  "> Governs: a table, a migration,",
  "> or retention",
  "> Paths: `**/migrations/**`,",
  "> `**/schema.ts`",
  ">",
  "> Not a field.",
  "",
  "## Retention",
  "",
  "`DATA-01` · Every table names its owner.",
  "",
  "`DATA-02` · Every index names its table.",
  "",
].join("\n");

let work: string;
let pkg: string;

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(work, "adopter-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(resolve(root, rel, ".."), { recursive: true });
    writeFileSync(resolve(root, rel), text);
  }
  return root;
}

function run(root: string, args: string[] = []) {
  const r = spawnSync(process.execPath, [join(pkg, "bin/check-docs.mjs"), ...args], { cwd: root, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "check-docs-"));
  pkg = join(work, "package");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "contracts"), { recursive: true });
  copyFileSync(BIN, join(pkg, "bin/check-docs.mjs"));
  writeFileSync(join(pkg, "contracts/data.md"), CONTRACT);
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("fences and wrapped citations", () => {
  it.each([
    ["a longer fence holding a shorter one", { "docs/a.md": "# A\n\n````md\n```\n[y](nope.md)\n```\n````\n" }],
    ["a citation that wraps after its path", { "docs/a.md": "# A\n\nHow it is set up is in `docs/b.md`\n§\"Setup\".\n", "docs/b.md": "# B\n\n## Setup\n" }],
  ])("accepts %s", (_name, files) => {
    const r = run(tree(files as unknown as Record<string, string>));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("reads the text after a longer fence closes", () => {
    expect(run(tree({ "docs/a.md": "# A\n\n````md\n```\n````\n\n[x](nope.md)\n" })).stderr).toContain("docs/a.md:7: broken relative link -> nope.md");
  });

  it("refuses a wrapped citation whose heading, or whose contract, is missing", () => {
    const root = tree({ "docs/a.md": "# A\n\nHow it is set up is in `docs/b.md`\n§\"Teardown\", and `contracts/none.md`\n§\"Setup\".\n", "docs/b.md": "# B\n\n## Setup\n" });
    const { stderr } = run(root);
    expect(stderr).toContain('docs/a.md:4: docs/b.md has no heading "Teardown"');
    expect(stderr).toContain("docs/a.md:5: cites contracts/none.md, which is not in the tree");
  });
});

describe("check-docs in an adopting tree", () => {
  it("resolves rule IDs and quoted headings against the shipped doctrine", () => {
    const root = tree({
      "README.md": '# App\n\nOwners per `DATA-01` and `DATA-02`; see `contracts/data.md` §"Retention".\n',
    });
    const r = run(root);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("1 Markdown file(s) checked");
    expect(r.stdout).toContain("against 1 shipped contract file(s)");
  });

  it("refuses a rule ID, heading or contract the doctrine does not have", () => {
    const root = tree({
      "README.md": '# App\n\n`DATA-09`; `contracts/data.md` "Erasure"; `contracts/gone.md` "Scope".\n',
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cites rule ID DATA-09, which no contract defines");
    expect(r.stderr).toContain('contracts/data.md has no heading "Erasure"');
    expect(r.stderr).toContain("cites contracts/gone.md, which is not in the tree");
  });

  it("prefers the tree's own contracts/ over the shipped copy", () => {
    const root = tree({
      "README.md": "# App\n\nSee `DATA-01`.\n",
      "contracts/data.md": "# Data\n\n`DATA-05` · Local.\n",
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cites rule ID DATA-01, which no contract defines");
  });

  it("checks citations inside doctrine-local/", () => {
    const root = tree({
      "README.md": "# App\n",
      "doctrine-local/departures.md": '# Departures\n\nSee `DATA-01` and `contracts/data.md` "Retention".\n',
    });
    const r = run(root);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("2 Markdown file(s) checked");
  });

  it("refuses a broken citation inside doctrine-local/", () => {
    const root = tree({
      "README.md": "# App\n",
      "doctrine-local/departures.md": '# Departures\n\nSee `DATA-09` and `contracts/data.md` "Erasure".\n',
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("doctrine-local/departures.md:");
    expect(r.stderr).toContain("cites rule ID DATA-09, which no contract defines");
    expect(r.stderr).toContain('contracts/data.md has no heading "Erasure"');
  });

  it("resolves a citation of a doctrine-local document", () => {
    const root = tree({
      "README.md": '# App\n\nSee `doctrine-local/departures.md` "No such heading".\n',
      "doctrine-local/departures.md": "# Departures\n",
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("doctrine-local/departures.md has no heading");
  });
});

describe("check-docs routing", () => {
  const INSTALLED = "node_modules/@yourfriendaaron/contracts/contracts";
  const ARGS = ["--emit-routing", "out/index.md", "--emit-cites", "out/cites.ts"];
  const emitted = (root: string) => ({
    index: readFileSync(join(root, "out/index.md"), "utf8"),
    cites: readFileSync(join(root, "out/cites.ts"), "utf8"),
  });

  it("gives an adopting tree the installed path of each contract, continuation lines joined", () => {
    const root = tree({ "README.md": "# App\n" });
    expect(run(root, ARGS).status).toBe(0);
    const { index, cites } = emitted(root);
    expect(index).toContain(
      `- \`${INSTALLED}/data.md\` (\`DATA-\`): a table, a migration, or retention · Paths: \`**/migrations/**\`, \`**/schema.ts\`\n`,
    );
    expect(index).not.toContain("Not a field");
    expect(cites).toContain(`"DATA-01": "DATA-01 (${INSTALLED}/data.md)"`);
  });

  it("cites only paths that resolve from an adopter's root, in files that define the ID", () => {
    const root = tree({ "README.md": "# App\n" });
    const installed = join(root, "node_modules/@yourfriendaaron/contracts");
    const source = resolve(import.meta.dirname, "..");
    cpSync(join(source, "bin"), join(installed, "bin"), { recursive: true });
    cpSync(join(source, "package.json"), join(installed, "package.json"));
    cpSync(resolve(source, "../../contracts"), join(installed, "contracts"), { recursive: true });
    const r = spawnSync(process.execPath, [join(installed, "bin/check-docs.mjs"), ...ARGS], { cwd: root });
    expect(r.status).toBe(0);
    const { index, cites } = emitted(root);

    const pointed = [...index.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1] as string);
    expect(pointed.length).toBeGreaterThan(20);
    expect(pointed.filter((p) => !existsSync(join(root, p)))).toEqual([]);

    const cited = [...cites.matchAll(/^ {2}"([A-Z]+)-(\d+)([a-z]?)": "\S+ \(([^)]+)\)"/gm)];
    expect(cited.length).toBeGreaterThan(200);
    const undefinedIn = cited.filter(([, prefix, n, letter, path]) => {
      const text = readFileSync(join(root, path as string), "utf8");
      const subRule = letter !== "" && text.includes(`**${Number(n)}${letter}.**`);
      return !subRule && !new RegExp(`\`${prefix}-${n}${letter}\`\\s*·`).test(text);
    });
    expect(undefinedIn.map((m) => m[0])).toEqual([]);
  });

  it("follows a header change with no hand edit, and a second run changes nothing", () => {
    const guide = (governs: string) => `# Ops\n\n> Governs: ${governs}\n`;
    const root = tree({
      "contracts/data.md": CONTRACT,
      "contracts/guides/ops.md": guide("a deploy"),
      "contracts/README.md": "# Contracts\n",
    });
    expect(run(root, ARGS).status).toBe(0);
    const first = emitted(root);
    expect(first.index).toContain("- `contracts/guides/ops.md`: a deploy\n");
    expect(first.index.indexOf("contracts/data.md")).toBeLessThan(first.index.indexOf("contracts/guides/ops.md"));
    expect(first.index).not.toContain("README");
    expect(run(root, ARGS).status).toBe(0);
    expect(emitted(root)).toEqual(first);

    writeFileSync(join(root, "contracts/guides/ops.md"), guide("a rollback"));
    expect(run(root, ARGS).status).toBe(0);
    expect(emitted(root).index).toContain("- `contracts/guides/ops.md`: a rollback\n");
    expect(emitted(root).cites).toBe(first.cites);
  });

  it("refuses a contract or guide with no Governs line, and still writes both outputs", () => {
    const root = tree({
      "contracts/data.md": "# Data\n\n> Tier 1 contract\n\n`DATA-01` · Owners.\n",
      "contracts/guides/ops.md": "# Ops\n\n> Governs: a deploy\n> Paths: none\n",
    });
    const r = run(root, ARGS);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("contracts/data.md: no '> Governs:' line");
    expect(r.stderr).toContain("contracts/guides/ops.md: '> Paths:' names no backticked glob");
    expect(emitted(root).cites).toContain('"DATA-01"');
  });

  it("reads only the blockquote under the heading, and only Governs and Paths start a field", () => {
    const root = tree({
      "contracts/data.md": "# Data\n\nProse.\n\n> Governs: a quoted line further down\n\n`DATA-01` · Owners.\n",
      "contracts/guides/ops.md": "# Ops\n\n> Governs: a deploy, or a\n> Rollback: the same way\n",
    });
    const r = run(root, ARGS);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("contracts/data.md: no '> Governs:' line");
    expect(emitted(root).index).toContain("- `contracts/guides/ops.md`: a deploy, or a Rollback: the same way\n");
  });
});

describe("check-docs citation convention", () => {
  const RULES = [
    "# Data",
    "",
    "> Governs: a table",
    "",
    "## Ownership",
    "",
    "1. `DATA-01` · **Every table names its owner in the schema comment.** A",
    "   migration lacking the comment is refused.",
    "",
    "   **1a.** The owner is a team alias, never a personal mailbox. It is",
    "   reviewed yearly.",
    "",
  ].join("\n");
  const findings = (stderr: string, kind: string) =>
    stderr.split("\n").filter((l) => l.includes(kind) && !l.includes("finding(s)"));

  it("reports every section-number citation, in prose and inline code", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "README.md": [
        "# App",
        "",
        "See `contracts/data.md` \u00a73 and \u00a74.1–\u00a74.2, or `\u00a79`.",
        "Also section 5, sections 6 and 7, rule 3 of the list, rules 4 and 5, and",
        "`ADOPTION.md` 0.2. A cite broken over a line: section",
        "8 of the guide.",
        "",
      ].join("\n"),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(findings(r.stderr, "section-number citation").map((l) => l.replace(/^check-docs: |": .*$/g, ""))).toEqual([
      'README.md:3: section-number citation "\u00a73',
      'README.md:3: section-number citation "\u00a74.1',
      'README.md:3: section-number citation "\u00a74.2',
      'README.md:3: section-number citation "\u00a79',
      'README.md:4: section-number citation "section 5',
      'README.md:4: section-number citation "sections 6',
      'README.md:4: section-number citation "rule 3',
      'README.md:4: section-number citation "rules 4',
      'README.md:5: section-number citation "section 8',
      'README.md:5: section-number citation "`ADOPTION.md` 0.2',
    ]);
  });

  it("accepts a quoted heading, an external RFC section and a fenced block", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "README.md": [
        "# App",
        "",
        'See `contracts/data.md` "Ownership", §"App", RFC 8693 §2.1 and RFC 7519 §4.1.3–§4.1.4.',
        "",
        "```",
        "\u00a73, section 4, rule 5",
        "## 2. Not a heading",
        "```",
        "",
      ].join("\n"),
    });
    const r = run(root);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("reports every numbered heading and numbered step lead", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "README.md": [
        "# App",
        "",
        "## 4. Setup",
        "",
        "### 9.3 Ports",
        "",
        "## 0.1 Intake",
        "",
        "## 3a. Runtime",
        "",
        "## 2026 roadmap",
        "",
        "**0.2 Write the model.** Then stop.",
        "",
        "**1a.** A lettered lead.",
        "",
      ].join("\n"),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(findings(r.stderr, "numbered").map((l) => l.replace("check-docs: ", ""))).toEqual([
      'README.md:3: numbered heading "4. Setup"',
      'README.md:5: numbered heading "9.3 Ports"',
      'README.md:7: numbered heading "0.1 Intake"',
      'README.md:9: numbered heading "3a. Runtime"',
      'README.md:13: numbered step lead "0.2 Write the model."',
    ]);
  });

  it("reports a restatement with the rule's ID and home, at each place it occurs", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/guides/ops.md": [
        "# Ops",
        "",
        "> Governs: a deploy",
        "",
        "Before a deploy, run the migration script and watch the dashboard until the",
        "queue drains (`DATA-01`).",
        "",
        "- Each table names its owner in a schema comment (`DATA-01`).",
        "- Owners are a team alias and never a personal mailbox",
        "  (`DATA-01a`).",
        "",
        "| Rule | Text |",
        "| --- | --- |",
        "| `DATA-01` | Every table names its owner in the schema comment. |",
        "",
      ].join("\n"),
      "README.md": "# App\n\nA migration lacking the owner comment is refused, per `DATA-01`.\n",
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(findings(r.stderr, "restates").map((l) => l.replace("check-docs: ", ""))).toEqual([
      "README.md:3: restates DATA-01, stated at contracts/data.md",
      "contracts/guides/ops.md:8: restates DATA-01, stated at contracts/data.md",
      "contracts/guides/ops.md:10: restates DATA-01a, stated at contracts/data.md",
    ]);
  });

  it("reports a restatement of the shipped doctrine in an adopting tree", () => {
    const root = tree({ "README.md": "# App\n\nEvery table names its owner (`DATA-01`).\n" });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("README.md:3: restates DATA-01, stated at contracts/data.md");
  });

  const POINTER = "A migration lacking the owner comment on its table is refused (`DATA-01`).";
  const audit = (body: string[]) =>
    ["# Audit", "", "> Governs: an audit row", "", "## Rows", "", ...body, ""].join("\n");

  it("reads a bare parenthetical ID in a contract's rule body or numbered step as a citation", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/audit.md": audit([
        "1. `AUD-01` · **Every audit row carries a correlation id.**",
        `   ${POINTER}`,
        "",
        "   **1a.** The id is minted once.",
        `   ${POINTER}`,
        "",
        "## Steps",
        "",
        "1. **Check.** Parse the input.",
        `4a. **Refuse.** ${POINTER}`,
      ]),
    });
    const r = run(root);
    expect(findings(r.stderr, "restates")).toEqual([]);
    expect(r.status).toBe(0);
  });

  it("still reports that sentence in a guide, the README and a contract's plain paragraph", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/audit.md": audit(["1. `AUD-01` · **Every audit row carries a correlation id.**", "", "## Notes", "", POINTER]),
      "contracts/guides/ops.md": ["# Ops", "", "> Governs: a deploy", "", `1. ${POINTER}`, ""].join("\n"),
      "contracts/README.md": `# Contracts\n\n1. ${POINTER}\n`,
      "README.md": `# App\n\n${POINTER}\n`,
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(findings(r.stderr, "restates").map((l) => l.replace("check-docs: ", ""))).toEqual([
      "README.md:3: restates DATA-01, stated at contracts/data.md",
      "contracts/README.md:3: restates DATA-01, stated at contracts/data.md",
      "contracts/audit.md:11: restates DATA-01, stated at contracts/data.md",
      "contracts/guides/ops.md:5: restates DATA-01, stated at contracts/data.md",
    ]);
  });

  it("reports a rule's statement repeated in a rule body beside its bare parenthetical ID", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/audit.md": audit([
        "1. `AUD-01` · **Every audit row carries a correlation id.** Every table",
        "   names its owner in the schema comment (`DATA-01`).",
      ]),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(findings(r.stderr, "restates").map((l) => l.replace("check-docs: ", ""))).toEqual([
      "contracts/audit.md:8: restates DATA-01, stated at contracts/data.md",
    ]);
  });

  it("never counts a word in inline code as the cited rule's", () => {
    const command = "Run `scripts/refuse-migration --lacking --table comment --schema` first (`DATA-01`).";
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/guides/ops.md": ["# Ops", "", "> Governs: a deploy", "", command, ""].join("\n"),
      "README.md": `# App\n\n${command}\n`,
    });
    const r = run(root);
    expect(findings(r.stderr, "restates")).toEqual([]);
    expect(r.status).toBe(0);
    const bare = tree({
      "contracts/data.md": RULES,
      "README.md": `# App\n\n${command.replaceAll("`scripts", "scripts").replace("schema`", "schema")}\n`,
    });
    expect(run(bare).stderr).toContain("README.md:3: restates DATA-01, stated at contracts/data.md");
  });

  it("reports a rule's statement copied verbatim with inline code in it", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "contracts/guides/ops.md": [
        "# Ops",
        "",
        "> Governs: a deploy",
        "",
        "**Every `table` names its `owner` in the schema comment.** (`DATA-01`)",
        "",
      ].join("\n"),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("contracts/guides/ops.md:5: restates DATA-01, stated at contracts/data.md");
  });

  it("exempts a decision record from the position and restatement checks", () => {
    const root = tree({
      "contracts/data.md": RULES,
      "README.md": "# App\n",
      "docs/adr/0001-owners.md": [
        "# 1. Owners",
        "",
        "Status: accepted",
        "",
        "## 2. Decision",
        "",
        "Per `contracts/data.md` \u00a73 and section 4, every table names its owner in the",
        "schema comment (`DATA-01`).",
        "",
      ].join("\n"),
    });
    const r = run(root);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("resolves only rule IDs inside a decision record of an adopting tree", () => {
    const cites = [
      "Per `contracts/data.md` \u00a73.",
      'See `contracts/data.md` "Versioning".',
      "",
    ];
    const adr = ["# 1. X", "", "Status: accepted", "", ...cites].join("\n");
    const ok = run(tree({ "README.md": "# App\n", "docs/adr/0001-x.md": adr }));
    expect(ok.stderr).toBe("");
    expect(ok.status).toBe(0);

    const local = run(
      tree({ "README.md": "# App\n", "doctrine-local/notes.md": ["# Notes", "", ...cites].join("\n") }),
    );
    expect(local.status).toBe(1);
    expect(local.stderr).toContain("section-number citation");
    expect(local.stderr).toContain('contracts/data.md has no heading "Versioning"');

    const id = run(
      tree({ "README.md": "# App\n", "docs/adr/0001-x.md": `${adr}\nAlso \`DATA-99\`.\n` }),
    );
    expect(id.status).toBe(1);
    expect(id.stderr).toContain("cites rule ID DATA-99, which no contract defines");
  });

  it("emits an index of rules and headings that carries no section number", () => {
    const root = tree({ "contracts/data.md": RULES, "README.md": "# App\n" });
    expect(run(root, ["--emit-index", "out/index.json"]).status).toBe(0);
    const index = JSON.parse(readFileSync(join(root, "out/index.json"), "utf8"));
    expect(index.schema).toBe("actionspace/docs-index@3");
    expect(index.rules.map((r: { id: string }) => r.id)).toEqual(["DATA-01", "DATA-01a"]);
    expect(index.anchors).toContainEqual({ file: "contracts/data.md", level: 2, heading: "Ownership" });
  });
});

describe("check-docs finished evidence", () => {
  const NOTE = ["# Synthesis", "", "## 1. Findings", "", "**1.2 Sources.** As §3.1 and section 4 show.", ""].join("\n");
  const departures = (...items: string[]) =>
    ["# Departures", "", "## Finished evidence", "", "Research notes the decision records cite.", "", ...items, ""].join("\n");
  const refused = (stderr: string, line: number, path: string, why: string) =>
    expect(stderr).toContain(`doctrine-local/departures.md:${line}: exempt path ${path} ${why}\n`);

  it("reports position in docs/ when nothing is declared, and names no exemption on either exit", () => {
    const bare = run(tree({ "README.md": "# App\n", "docs/research/synthesis.md": NOTE }));
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain('docs/research/synthesis.md:3: numbered heading "1. Findings"');
    expect(bare.stderr).toContain('docs/research/synthesis.md:5: numbered step lead "1.2 Sources."');
    expect(bare.stderr).toContain('docs/research/synthesis.md:5: section-number citation "§3.1"');
    expect(bare.stderr).toContain('docs/research/synthesis.md:5: section-number citation "section 4"');
    expect(bare.stderr).toContain("check-docs: 4 finding(s) across 2 Markdown file(s)\n");

    const clean = run(tree({ "README.md": "# App\n", "doctrine-local/departures.md": "# Departures\n" }));
    expect(clean.status).toBe(0);
    expect(clean.stdout).toBe(
      "ok: 2 Markdown file(s) checked (root, contracts/, templates/, docs/, doctrine-local/), against 1 shipped contract file(s)\n",
    );
  });

  it("skips the position check for a declared directory and file, and names both on both exits", () => {
    const root = tree({
      "README.md": "# App\n",
      "docs/research/synthesis.md": NOTE,
      "docs/research/deep/audit.md": NOTE,
      "docs/spike.md": NOTE,
      "docs/open.md": NOTE,
      "doctrine-local/departures.md": departures(
        "- `docs/research/`: the research notes, closed with the study.",
        "* `docs/spike.md` quoted by section in a decision record",
      ),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("check-docs: docs/research/");
    expect(r.stderr).not.toContain("check-docs: docs/spike.md");
    expect(r.stderr).toContain('docs/open.md:3: numbered heading "1. Findings"');
    expect(r.stderr).toContain(
      "check-docs: 4 finding(s) across 6 Markdown file(s); position check skipped for docs/research/, docs/spike.md\n",
    );

    rmSync(join(root, "docs/open.md"));
    const ok = run(root);
    expect(ok.stderr).toBe("");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("5 Markdown file(s) checked");
    expect(ok.stdout.endsWith("; position check skipped for docs/research/, docs/spike.md\n")).toBe(true);
  });

  it("still resolves rule IDs, links, heading citations, tables and restatements inside an exempt path", () => {
    const root = tree({
      "README.md": "# App\n",
      "docs/research/synthesis.md": [
        NOTE,
        "Per `DATA-09`, see [the audit](audit.md) and `contracts/data.md` \"Erasure\".",
        "",
        "| a | b |",
        "| a |",
        "",
        "Every table names its owner (`DATA-01`).",
        "",
      ].join("\n"),
      "doctrine-local/departures.md": departures("- `docs/research/`: the research notes."),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docs/research/synthesis.md:7: cites rule ID DATA-09, which no contract defines");
    expect(r.stderr).toContain("docs/research/synthesis.md:7: broken relative link -> audit.md");
    expect(r.stderr).toContain('docs/research/synthesis.md:7: contracts/data.md has no heading "Erasure"');
    expect(r.stderr).toContain("docs/research/synthesis.md:10: table row has 2 columns, expected 3");
    expect(r.stderr).toContain("docs/research/synthesis.md:12: restates DATA-01, stated at contracts/data.md");
    expect(r.stderr).toContain("5 finding(s)");
  });

  it("refuses an entry that does not exist, and exempts nothing through it", () => {
    const root = tree({
      "README.md": "# App\n",
      "docs/research/synthesis.md": NOTE,
      "doctrine-local/departures.md": departures(
        "- `docs/reserach/`: the research notes.",
        "- `docs/gone.md`: a spike.",
        "- `docs/research/synthesis.md/`: a file named as a directory.",
      ),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    refused(r.stderr, 7, "docs/reserach/", "does not exist");
    refused(r.stderr, 8, "docs/gone.md", "does not exist");
    refused(r.stderr, 9, "docs/research/synthesis.md/", "does not exist");
    expect(r.stderr).toContain("docs/research/synthesis.md:3: numbered heading");
    expect(r.stderr).not.toContain("position check skipped");
  });

  it("refuses an entry that covers no checked Markdown file", () => {
    const root = tree({
      "README.md": "# App\n",
      "docs/img/x.txt": "x\n",
      "docs/empty/.keep": "",
      "doctrine-local/departures.md": departures(
        "- `docs/img/`: figures.",
        "- `docs/img/x.txt`: a figure.",
        "- `docs/empty`: nothing yet.",
      ),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    refused(r.stderr, 7, "docs/img/", "covers no checked Markdown file");
    refused(r.stderr, 8, "docs/img/x.txt", "covers no checked Markdown file");
    refused(r.stderr, 9, "docs/empty", "covers no checked Markdown file");
    expect(r.stderr).toContain("check-docs: 3 finding(s) across 2 Markdown file(s)\n");
  });

  it("accepts only paths under docs/, never docs itself or the decision records", () => {
    const outside = [
      "AGENTS.md",
      "README.md",
      "doctrine-local/",
      "templates/",
      "contracts/",
      "docs/../contracts/data.md",
      "docs",
      "docs/",
      ".",
      "../",
      "apps/crm/",
    ];
    const root = tree({
      "README.md": NOTE,
      "AGENTS.md": NOTE,
      "contracts/data.md": CONTRACT,
      "templates/x.md": NOTE,
      "apps/crm/README.md": NOTE,
      "docs/adr/0001-x.md": "# 1. X\n\nStatus: accepted\n",
      "docs/notes.md": NOTE,
      "doctrine-local/departures.md": departures(
        ...outside.map((p) => `- \`${p}\`: living text.`),
        "- `docs/adr/`: the records.",
        "- `docs/adr/0001-x.md`: one record.",
      ),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    outside.forEach((p, n) => refused(r.stderr, 7 + n, p, "is not under docs/"));
    refused(r.stderr, 18, "docs/adr/", "is a decision record path, which is skipped without an entry");
    refused(r.stderr, 19, "docs/adr/0001-x.md", "is a decision record path, which is skipped without an entry");
    for (const file of ["README.md", "AGENTS.md", "templates/x.md", "docs/notes.md"]) {
      expect(r.stderr).toContain(`check-docs: ${file}:3: numbered heading`);
    }
    expect(r.stderr).not.toContain("position check skipped");
  });

  it("refuses an entry with no reason, and the heading with no entry", () => {
    const root = tree({
      "README.md": "# App\n",
      "docs/spike.md": NOTE,
      "docs/research/synthesis.md": NOTE,
      "doctrine-local/departures.md": departures("- `docs/spike.md`", "- `docs/research/`: --", "- `docs/research/synthesis.md` <!-- why -->"),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    refused(r.stderr, 7, "docs/spike.md", "carries no reason after the path");
    refused(r.stderr, 8, "docs/research/", "carries no reason after the path");
    refused(r.stderr, 9, "docs/research/synthesis.md", "carries no reason after the path");
    expect(r.stderr).toContain("docs/spike.md:3: numbered heading");
    expect(r.stderr).toContain("docs/research/synthesis.md:3: numbered heading");

    const empty = run(tree({ "README.md": "# App\n", "doctrine-local/departures.md": departures("- no path here") }));
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('doctrine-local/departures.md:3: "Finished evidence" names no exempt path');
  });

  it.each([
    ["an HTML comment on one line", ["## Finished evidence", "", "<!-- - `docs/a.md`: hidden. -->", "- `docs/b.md`: shown."]],
    ["an HTML comment over lines", ["## Finished evidence", "", "<!--", "- `docs/a.md`: hidden.", "-->", "- `docs/b.md`: shown."]],
    ["a fenced block", ["## Finished evidence", "", "```", "- `docs/a.md`: an example.", "```", "- `docs/b.md`: shown."]],
    ["a nested list item", ["## Finished evidence", "", "- `docs/b.md`: shown.", "  - `docs/a.md`: nested."]],
    ["a deeper heading of the name", ["## Other", "", "### Finished evidence", "", "- `docs/a.md`: deeper.", "", "## Finished evidence", "", "- `docs/b.md`: shown."]],
    ["a top-level heading of the name", ["# Finished evidence", "", "- `docs/a.md`: the title.", "", "## Finished evidence", "", "- `docs/b.md`: shown."]],
    ["the next departure's section", ["## Finished evidence", "", "### Why", "", "- `docs/b.md`: shown.", "", "## Other", "", "- `docs/a.md`: another departure."]],
  ])("reads no entry from %s", (_, body) => {
    const root = tree({
      "README.md": "# App\n\n## Finished evidence\n\n- `docs/a.md`: not the departures file.\n",
      "docs/a.md": NOTE,
      "docs/b.md": NOTE,
      "doctrine-local/departures.md": ["# Departures", "", ...body, ""].join("\n"),
    });
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("check-docs: docs/a.md:3: numbered heading");
    expect(r.stderr).not.toContain("check-docs: docs/b.md");
    expect(r.stderr).toContain("check-docs: 4 finding(s) across 4 Markdown file(s); position check skipped for docs/b.md\n");
  });
});

describe("work kept as a file (PLAN-01a)", () => {
  const DOC = "# Notes\n\nText.\n";
  const FINDING = "named as a handoff, session log, scratch or plan file";

  it.each([
    "HANDOFF.md",
    "docs/handoff-2026-10-12.md",
    "docs/billing-hand-off.md",
    "docs/session-log.md",
    "docs/session_logs/monday.md",
    "docs/handoffs/billing.md",
    "docs/scratch-spec.md",
    "PLAN.md",
    "docs/plan-2.md",
    "docs/implementation-plan.md",
  ])("refuses %s, and says where the work goes or how the document is exempted", (rel) => {
    const r = run(tree({ "README.md": "# App\n", [rel]: DOC }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`check-docs: ${rel}: ${FINDING}`);
    expect(r.stderr).toContain("Move the work into a bead");
    expect(r.stderr).toContain('under "## Domain documents" in doctrine-local/departures.md (PLAN-01a)');
    expect(r.stderr).toContain("check-docs: 1 finding(s) across 2 Markdown file(s)");
  });

  it("passes a document that only shares a word with one", () => {
    const r = run(
      tree({
        "README.md": "# App\n",
        "docs/plan-tracking.md": DOC,
        "docs/test-plan.md": DOC,
        "docs/planning.md": DOC,
        "docs/scratchpad-format.md": DOC,
        "docs/runbooks/restore.md": DOC,
        "docs/product/plans.md": DOC,
        "docs/specs/plans/pricing.md": DOC,
      }),
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("passes a domain document the adopter lists with its reason, as a file or a directory", () => {
    const files = {
      "README.md": "# App\n",
      "docs/specs/shift-handoff.md": DOC,
      "docs/runbooks/on-call-handoff.md": DOC,
      "templates/handoffs/ward.md": DOC,
    };
    const bare = run(tree(files));
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain("check-docs: 3 finding(s)");

    const r = run(
      tree({
        ...files,
        "doctrine-local/departures.md": [
          "# Departures",
          "",
          "## Domain documents",
          "",
          "- `docs/specs/shift-handoff.md`: the nursing shift handoff is the product's subject.",
          "- `docs/runbooks/on-call-handoff.md`: the on-call rota's runbook.",
          "- `templates/handoffs/`: the ward handoff forms the app prints.",
          "",
        ].join("\n"),
      }),
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("holds an exemption to a real path with a reason, and exempts nothing else", () => {
    const r = run(
      tree({
        "README.md": "# App\n",
        "docs/specs/shift-handoff.md": DOC,
        "docs/handoff.md": DOC,
        "doctrine-local/departures.md": [
          "# Departures",
          "",
          "## Domain documents",
          "",
          "- `docs/specs/shift-handoff.md`",
          "- `docs/gone-handoff.md`: moved.",
          "- `../elsewhere/handoff.md`: outside.",
          "",
        ].join("\n"),
      }),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("doctrine-local/departures.md:5: exempt path docs/specs/shift-handoff.md carries no reason after the path");
    expect(r.stderr).toContain("doctrine-local/departures.md:6: exempt path docs/gone-handoff.md does not exist");
    expect(r.stderr).toContain("doctrine-local/departures.md:7: exempt path ../elsewhere/handoff.md is not a path inside the repository");
    expect(r.stderr).toContain(`check-docs: docs/specs/shift-handoff.md: ${FINDING}`);
    expect(r.stderr).toContain(`check-docs: docs/handoff.md: ${FINDING}`);
  });

  it("keeps the two exemption lists apart", () => {
    const r = run(
      tree({
        "README.md": "# App\n",
        "docs/specs/shift-handoff.md": DOC,
        "doctrine-local/departures.md": "# Departures\n\n## Finished evidence\n\n- `docs/specs/shift-handoff.md`: a finished spec.\n",
      }),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`check-docs: docs/specs/shift-handoff.md: ${FINDING}`);
  });

  it("passes this repository's own corpus", () => {
    const r = spawnSync(process.execPath, [BIN, resolve(import.meta.dirname, "../../..")], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});

describe("check-docs excerpts and links", () => {
  const SOURCE = ["export const AGENT = {", '  name: "watcher",', '  version: "1.0.0",', "};", ""].join("\n");
  const readme = (block: string, link = "./src/agent.ts") =>
    ["# App", "", `See [the agent](${link}).`, "", "<!-- excerpt: ./src/agent.ts -->", "```ts", block, "```", ""].join("\n");

  it("passes an excerpt copied verbatim from the file it names", () => {
    const r = run(tree({ "README.md": readme('  name: "watcher",\n  version: "1.0.0",'), "src/agent.ts": SOURCE }));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("refuses an excerpt the file does not hold verbatim, a missing file, an empty block, and a marker with no block", () => {
    const changed = run(tree({ "README.md": readme('  name: "watcher",\n  version: "2.0.0",'), "src/agent.ts": SOURCE }));
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("check-docs: README.md:5: excerpt is not verbatim in ./src/agent.ts");

    const reindented = run(tree({ "README.md": readme('name: "watcher",'), "src/agent.ts": SOURCE }));
    expect(reindented.status).toBe(1);
    expect(reindented.stderr).toContain("README.md:5: excerpt is not verbatim");

    const missing = run(tree({ "README.md": readme("export const AGENT = {", "./README.md") }));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("README.md:5: excerpt names a file that does not exist -> ./src/agent.ts");

    const empty = run(tree({ "README.md": readme(""), "src/agent.ts": SOURCE }));
    expect(empty.stderr).toContain("README.md:5: excerpt is empty");

    const loose = run(tree({ "README.md": "# App\n\n<!-- excerpt: ./src/agent.ts -->\n\nText.\n\n<!-- excerpt: ./src/agent.ts -->", "src/agent.ts": SOURCE }));
    expect(loose.status).toBe(1);
    expect(loose.stderr).toContain("README.md:3: excerpt marker has no fenced block on its next line");
    expect(loose.stderr).toContain("README.md:7: excerpt marker has no fenced block on its next line");
  });

  it("refuses an HTML comment opened inside another, and passes comments side by side", () => {
    const nested = run(tree({ "README.md": "<!--\nEdit notes: each block follows a\n`<!-- excerpt: <path> -->` marker.\n-->\n\n# App\n" }));
    expect(nested.status).toBe(1);
    expect(nested.stderr).toContain("README.md:3: a comment opens inside the comment from line 1");

    const apart = run(tree({ "README.md": "<!--\nEdit notes.\n-->\n\n# App\n\n<!-- one --> text <!-- two -->\n" }));
    expect(apart.stderr).toBe("");
    expect(apart.status).toBe(0);
  });

  it("refuses a README link to a path the tree does not have", () => {
    const r = run(tree({ "README.md": readme("export const AGENT = {", "./test/journey/gone.test.ts"), "src/agent.ts": SOURCE }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("check-docs: README.md:3: broken relative link -> ./test/journey/gone.test.ts");
  });
});

describe("check-docs restatement scope", () => {
  const contract = (data04: string, data01 = "Every table names its owner in the schema comment.") =>
    [
      "# Data",
      "",
      "> Governs: a table",
      "",
      "## Ownership",
      "",
      `\`DATA-01\` · **${data01}**`,
      "",
      "`DATA-02` · **Every index names its owner.**",
      "",
      "`DATA-03` · **Every view names its owner.**",
      "",
      `\`DATA-04\` · **${data04}**`,
      "",
    ].join("\n");
  // Shares three of DATA-01's five statement words: a restatement only once
  // "names" and "owner" are common, or once DATA-01 is reworded to its words.
  const UNTOUCHED = "# App\n\nKeep the table schema comment short and readable for reviewers on call (`DATA-01`).\n";
  const RESTATES = "# Notes\n\nEvery table names its owner in the schema comment (`DATA-01`).\n";
  const restates = (stderr: string) =>
    stderr
      .split("\n")
      .filter((l) => l.includes("restates"))
      .map((l) => l.replace("check-docs: ", ""));

  function git(root: string, ...args: string[]) {
    const r = spawnSync(
      "git",
      ["-c", "user.name=check", "-c", "user.email=check@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
  }
  // A repository whose origin/main holds `files`, checked out on a branch.
  function repo(files: Record<string, string>): string {
    const root = tree(files);
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(root, "checkout", "-q", "-b", "change");
    return root;
  }
  const commit = (root: string, rel: string, text: string) => {
    writeFileSync(join(root, rel), text);
    git(root, "commit", "-q", "-am", "change");
  };

  it("fails a branch on a restatement in a file the change did not touch, as the base branch does", () => {
    const root = repo({ "contracts/data.md": contract("Every queue drains nightly."), "README.md": RESTATES });
    commit(root, "contracts/data.md", contract("Every queue drains nightly, then reports."));
    const branch = run(root);
    expect(restates(branch.stderr)).toEqual(["README.md:3: restates DATA-01, stated at contracts/data.md"]);
    expect(branch.status).toBe(1);
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--ff-only", "change");
    const base = run(root);
    expect(base.stderr).toBe(branch.stderr);
    expect(base.status).toBe(1);
  });

  it("reports an untouched file's restatement when an unrelated rule's edit moves the common words", () => {
    const ops = (last: string) => `# Ops\n\nRun the deploy (\`DATA-01\`).\n\n${last}\n`;
    const root = repo({
      "contracts/data.md": contract("Every queue drains nightly."),
      "README.md": UNTOUCHED,
      "docs/ops.md": ops("Watch the queue."),
    });
    expect(restates(run(root).stderr)).toEqual([]);
    commit(root, "contracts/data.md", contract("Every queue names its owner and drains nightly."));
    commit(root, "docs/ops.md", ops("Every table names its owner in the schema comment (`DATA-01`)."));
    writeFileSync(join(root, "docs/notes.md"), RESTATES);
    const r = run(root);
    expect(restates(r.stderr)).toEqual([
      "README.md:3: restates DATA-01, stated at contracts/data.md",
      "docs/notes.md:3: restates DATA-01, stated at contracts/data.md",
      "docs/ops.md:5: restates DATA-01, stated at contracts/data.md",
    ]);
    expect(r.status).toBe(1);
  });

  it("reports a reworded rule's new restatement in a file the change did not touch", () => {
    const root = repo({ "contracts/data.md": contract("Every queue drains nightly."), "README.md": UNTOUCHED });
    expect(restates(run(root).stderr)).toEqual([]);
    commit(root, "contracts/data.md", contract("Every queue drains nightly.", "Every table keeps a short schema comment."));
    const r = run(root);
    expect(restates(r.stderr)).toEqual(["README.md:3: restates DATA-01, stated at contracts/data.md"]);
    expect(r.status).toBe(1);
  });

  it("reads the same with --full-scan or --base <ref>, which change nothing", () => {
    const root = repo({ "contracts/data.md": contract("Every queue drains nightly."), "README.md": UNTOUCHED });
    commit(root, "contracts/data.md", contract("Every queue names its owner and drains nightly."));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs/notes.md"), RESTATES);
    const r = run(root);
    expect(restates(r.stderr)).toEqual([
      "README.md:3: restates DATA-01, stated at contracts/data.md",
      "docs/notes.md:3: restates DATA-01, stated at contracts/data.md",
    ]);
    expect(r.status).toBe(1);
    for (const flags of [["--full-scan"], ["--base", "HEAD"]]) {
      const flagged = run(root, flags);
      expect(flagged.stderr, flags.join(" ")).toBe(r.stderr);
      expect(flagged.status, flags.join(" ")).toBe(1);
    }
  });
});

describe("check-docs after an upgrade, in an adopting tree", () => {
  // A package staged on its own, so a test can move its doctrine as an upgrade does.
  function stage(contracts: Record<string, string>): string {
    const at = mkdtempSync(join(work, "upgraded-"));
    mkdirSync(join(at, "bin"), { recursive: true });
    copyFileSync(BIN, join(at, "bin/check-docs.mjs"));
    for (const [rel, text] of Object.entries(contracts)) {
      mkdirSync(resolve(at, "contracts", rel, ".."), { recursive: true });
      writeFileSync(resolve(at, "contracts", rel), text);
    }
    return at;
  }
  const runWith = (at: string, root: string, args: string[] = []) => {
    const r = spawnSync(process.execPath, [join(at, "bin/check-docs.mjs"), ...args], { cwd: root, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  function git(root: string, ...args: string[]) {
    const r = spawnSync(
      "git",
      ["-c", "user.name=check", "-c", "user.email=check@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
  }
  function repo(files: Record<string, string>): string {
    const root = tree(files);
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(root, "checkout", "-q", "-b", "upgrade");
    return root;
  }
  const data = (rule: string) => `# Data\n\n> Governs: a table\n\n## Ownership\n\n\`DATA-01\` · **${rule}**\n\n\`DATA-02\` · **Every index is named.**\n\n\`DATA-03\` · **Every view is named.**\n`;
  const guide = (heading: string) => `# Ops\n\n> Governs: a deploy\n\n## ${heading}\n\nText.\n`;

  it("names the one guide a removed guide's cited heading moved to, and --write cites it there", () => {
    const at = stage({ "data.md": data("Every queue drains."), "guides/ops.md": guide("Rollback") });
    const root = tree({ "README.md": '# App\n\nOn a failed deploy, see `contracts/guides/deploy.md` "Rollback".\n' });
    const r = runWith(at, root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      'README.md:3: cites contracts/guides/deploy.md, which is not in the tree; the heading is in contracts/guides/ops.md: check-docs --write cites it there',
    );
    const w = runWith(at, root, ["--write"]);
    expect(w.stdout).toContain('check-docs: wrote README.md:3: `contracts/guides/ops.md` "Rollback"');
    expect(w.status, w.stderr).toBe(0);
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe('# App\n\nOn a failed deploy, see `contracts/guides/ops.md` "Rollback".\n');
    expect(runWith(at, root).status).toBe(0);
  });

  it("rewrites nothing when no other guide, or more than one, holds the heading", () => {
    const at = stage({ "data.md": data("Every queue drains."), "guides/ops.md": guide("Rollback"), "guides/run.md": guide("Rollback") });
    const text = '# App\n\nSee `contracts/guides/deploy.md` "Rollback" and `contracts/guides/ops.md` "Canary".\n';
    const root = tree({ "README.md": text });
    const w = runWith(at, root, ["--write"]);
    expect(w.status).toBe(1);
    expect(w.stdout).not.toContain("wrote");
    expect(w.stderr).toContain("README.md:3: cites contracts/guides/deploy.md, which is not in the tree\n");
    expect(w.stderr).toContain('README.md:3: contracts/guides/ops.md has no heading "Canary"\n');
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe(text);
  });

  it("warns on a restatement an upgrade moved onto an untouched line, and fails one on a line the change wrote", () => {
    const restates = "Every table names its owner in the schema comment (`DATA-01`).";
    const root = repo({ "README.md": `# App\n\n${restates}\n` });
    const before = runWith(stage({ "data.md": data("Every queue drains nightly.") }), root);
    expect(before.status, before.stderr).toBe(0);
    const at = stage({ "data.md": data("Every table names its owner.") });
    const upgraded = runWith(at, root);
    expect(upgraded.stderr).toContain("check-docs: warning: README.md:3: restates DATA-01, stated at contracts/data.md");
    expect(upgraded.status).toBe(0);
    writeFileSync(join(root, "docs.md"), `# Notes\n\n${restates}\n`);
    const fresh = runWith(at, root);
    expect(fresh.stderr).toContain("check-docs: docs.md:3: restates DATA-01");
    expect(fresh.status).toBe(1);
    rmSync(join(root, "docs.md"));
    writeFileSync(join(root, "README.md"), `# App\n\nIntro.\n\nEvery table names its owner in the schema comment, always (\`DATA-01\`).\n`);
    git(root, "commit", "-q", "-am", "edit");
    const edited = runWith(at, root);
    expect(edited.stderr).toContain("check-docs: README.md:5: restates DATA-01");
    expect(edited.status).toBe(1);
    expect(runWith(at, root, ["--base", "HEAD"]).status).toBe(0);
  });

  it("fails every restatement outside a git checkout", () => {
    const root = tree({ "README.md": "# App\n\nEvery table names its owner in the schema comment (`DATA-01`).\n" });
    const r = runWith(stage({ "data.md": data("Every table names its owner.") }), root);
    expect(r.stderr).toContain("check-docs: README.md:3: restates DATA-01");
    expect(r.status).toBe(1);
  });
});
