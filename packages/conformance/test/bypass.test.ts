/**
 * The two pull-request guards, each on a fixture that takes the bypass and
 * one that does not. Directive text is assembled from parts so this file adds
 * no line the suppression guard would read as a directive.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  addedLines,
  changedSources,
  checkLintConfig,
  checkSuppressions,
  isGuardedConfig,
  isLintConfig,
  selectGuards,
} from "../src/bypass.js";

const OFF = "eslint-" + "disable";
const LINE = "/" + "/ ";
const BLOCK = "/" + "* ";

/** Every line of `head` counts as added unless `added` narrows it. */
function source(head: string[], added?: number[], path = "apps/desk/src/capabilities/rooms.ts") {
  return { path, head: head.join("\n"), added: added ?? head.map((_, i) => i + 1) };
}

describe("an added suppression carries its reason", () => {
  it("fails a bare next-line disable and names the rule", () => {
    const verdict = checkSuppressions([
      source(["const a = 1;", `${LINE}${OFF}-next-line actionspace/no-raw-env`, "const b = process.env.B;"]),
    ]);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]?.where).toBe("apps/desk/src/capabilities/rooms.ts:2");
    expect(verdict.report).toContain("WF-19");
    expect(verdict.report).toContain("contracts/guides/enforcement.md");
  });

  it("fails a same-line disable, a block disable and a bare file-level disable", () => {
    const verdict = checkSuppressions([
      source([
        `const b = process.env.B; ${LINE}${OFF}-line actionspace/no-raw-env`,
        "",
        `${BLOCK}${OFF} actionspace/no-raw-console */`,
        "",
        `${BLOCK}${OFF} */`,
        "",
        `      {${BLOCK}${OFF}-next-line actionspace/no-identifier-in-ui-text */}`,
      ]),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["1", "3", "5", "7"]);
  });

  it("passes ESLint's own description", () => {
    const verdict = checkSuppressions([
      source([
        `${LINE}${OFF}-next-line actionspace/no-raw-env -- the accessor itself reads the variable`,
        `${BLOCK}${OFF} -- generated file */`,
      ]),
    ]);
    expect(verdict.ok).toBe(true);
  });

  it("passes a justification on the line above, in either comment form", () => {
    const verdict = checkSuppressions([
      source([
        "    // The sink is the console by definition.",
        `    ${LINE}${OFF}-next-line actionspace/no-raw-console`,
        "    console.log(line);",
        "  /* The test asserts the redaction of a logged secret. */",
        `  ${BLOCK}${OFF} actionspace/no-secret-logging */`,
        "  /* The wrapped line of a block comment",
        "   * counts too */",
        `${LINE}${OFF}-next-line actionspace/no-raw-env`,
      ]),
    ]);
    expect(verdict.ok).toBe(true);
  });

  it("does not take another directive, code or a blank line for the reason", () => {
    const verdict = checkSuppressions([
      source([
        `${LINE}${OFF}-next-line actionspace/no-raw-env -- read once at boot`,
        `${LINE}${OFF}-next-line actionspace/no-raw-console`,
        "const a = 1;",
        `${LINE}${OFF}-next-line actionspace/no-raw-console`,
        "//",
        `${LINE}${OFF}-next-line actionspace/no-raw-console`,
        `${LINE}${OFF}-next-line actionspace/no-raw-env --`,
      ]),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["2", "4", "6", "7"]);
  });

  it("takes a line opening with a bare * for a reason only inside a block comment", () => {
    const verdict = checkSuppressions([
      source(["const c = a", "  * b;", `${LINE}${OFF}-next-line actionspace/no-raw-env`, "const d = process.env.D;"]),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["3"]);
  });

  it("takes no * line for a reason when a /* the scan found in a string is all that opens it", () => {
    const verdict = checkSuppressions([
      source([
        'const glob = "src/**/*.ts";',
        "const c = a",
        "  * b;",
        `${LINE}${OFF}-next-line actionspace/no-raw-env`,
        "const d = process.env.D;",
      ]),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["4"]);
  });

  it("reads a directive after an HTML-like comment opener, as ESLint does in a script", () => {
    const OPEN = "<" + "!--";
    const CLOSE = "-" + "->";
    const verdict = checkSuppressions([
      source(
        [`console.log(1); ${OPEN} ${OFF}-line no-console`, `${CLOSE} ${OFF}-next-line no-console`, "console.log(2);"],
        undefined,
        "scripts/tool.cjs",
      ),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["1", "2"]);
    expect(checkSuppressions([source([`console.log(1); ${OPEN} ${OFF}-line no-console -- the CLI's own output`])]).ok).toBe(true);
  });

  it("finds an added comment in git's numbering when a CR, LS or PS stands before it", () => {
    const SAME = `${LINE}${OFF}-line actionspace/require-disable-reason, actionspace/no-raw-env`;
    for (const end of [" ", "\r", " "]) {
      const single = [`const s = "a${end}b"; const e = process.env.E; ${SAME}`];
      expect(checkSuppressions([source(single, [1])]).ok, JSON.stringify(end)).toBe(false);
      // Git counts three lines here; ESLint counts five. Only git's third is added.
      const multi = ["const a = 1;", `const s = "a${end}b${end}c";`, `const e = process.env.E; ${SAME}`];
      const verdict = checkSuppressions([source(multi, [3])]);
      expect(verdict.ok, JSON.stringify(end)).toBe(false);
      expect(checkSuppressions([source(multi, [1, 2])]).ok, JSON.stringify(end)).toBe(true);
    }
  });

  it("judges only the lines the pull request adds, in source files", () => {
    const bare = [`${LINE}${OFF}-next-line actionspace/no-raw-env`, "const b = process.env.B;"];
    expect(checkSuppressions([source(bare, [2])]).ok).toBe(true);
    expect(checkSuppressions([source(bare, undefined, "docs/notes.md")]).ok).toBe(true);
    expect(checkSuppressions([source(bare, undefined, "apps/desk/ui/Room.tsx")]).ok).toBe(false);
    expect(checkSuppressions([source(bare, undefined, "scripts/tool.mjs")]).ok).toBe(false);
  });

  it("refuses a configuration comment on a pack rule, with a reason or without", () => {
    const CONFIG = "eslint" + " ";
    const verdict = checkSuppressions([
      source([
        `${BLOCK}${CONFIG}actionspace/no-raw-env: "off" */`,
        "  // The accessor itself reads the variable.",
        `  ${BLOCK}${CONFIG}"actionspace/no-raw-env": ["error"] -- the accessor itself reads it */`,
        `${BLOCK}${CONFIG}no-console: 0, actionspace/no-raw-console: "off" */`,
      ]),
    ]);
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["1", "3", "4"]);
    expect(verdict.report).toContain("eslint.config");
  });

  it("holds a configuration comment on any other rule as a disable", () => {
    const CONFIG = "eslint" + " ";
    const verdict = checkSuppressions([
      source([
        `${BLOCK}${CONFIG}no-console: "off" */`,
        `${BLOCK}${CONFIG}no-console: "off" -- the CLI's own output */`,
        "// The CLI's own output is the one stdout writer.",
        `${BLOCK}${CONFIG}no-console: "off" */`,
        `${BLOCK}${CONFIG}no-console: "off" */`,
      ]),
    ]);
    // The last has a configuration comment above it, which is no reason.
    expect(verdict.findings.map((f) => f.where.split(":")[1])).toEqual(["1", "5"]);
  });

  it("judges comments, not lines: a block across lines, a CR, LS or PS line end, a second comment on a line", () => {
    const CONFIG = "eslint" + " ";
    const SELF = "actionspace" + "/require-disable-reason";
    const cases: [string, string[]][] = [
      // The block's opener alone on its line, and the label on the next.
      ["config, opener alone", ["/" + "*", `${CONFIG}${SELF}: "off" */`]],
      ["config, label alone", [`${BLOCK}eslint`, `${SELF}: "off" */`]],
      ["disable, label alone", ["/" + "*", `${OFF} no-console */`]],
      // A CR, LS or PS ends a line for ESLint, so what follows is code, not the comment's reason.
      ["config, CR", [`${BLOCK}${CONFIG}${SELF}: "off" */\rconst a = 1;`]],
      ["disable, CR", [`${LINE}${OFF}-next-line no-console\rconsole.log(1);`]],
      ["disable, LS", [`${LINE}${OFF}-next-line no-console\u2028console.log(1);`]],
      ["disable, PS", [`${LINE}${OFF}-next-line no-console\u2029console.log(1);`]],
      // A second comment on a line is judged too.
      ["config, second comment", [`/* fine */ ${BLOCK}${CONFIG}${SELF}: "off" */`]],
      ["disable, second comment", [`${BLOCK}${OFF}-line no-console -- ok */ ${BLOCK}${OFF} */`]],
    ];
    for (const [label, head] of cases) {
      const added = head.length === 1 ? [1] : [2];
      expect(checkSuppressions([source(head, added)]).ok, label).toBe(false);
    }
  });

  it("decodes the escapes of a rule key before it reads the pack's namespace", () => {
    const CONFIG = "eslint" + " ";
    for (const key of ['"actionspace\\/no-raw-env"', '"actionspace\\u002Fno-raw-env"', '"\\u0061ctionspace/no-raw-env"']) {
      const verdict = checkSuppressions([source(["// The accessor reads it.", `${BLOCK}${CONFIG}${key}: "off" -- the accessor */`])]);
      expect(verdict.findings.map((f) => f.where.split(":")[1]), key).toEqual(["2"]);
    }
  });

  it("is not triggered by prose that names the directive", () => {
    const verdict = checkSuppressions([
      source([`// Never answer a finding with ${OFF}; fix it.`, `const hint = "use ${OFF}-next-line";`]),
    ]);
    expect(verdict.ok).toBe(true);
  });
});

describe("addedLines reads a zero-context diff", () => {
  it("maps each file to the lines it gains", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3,2 @@ function a() {",
      "-old",
      "+new",
      "+++ b/not-a-header.ts",
      "@@ -9,0 +11 @@",
      "+tail",
      "\\ No newline at end of file",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-x",
      "-y",
      "diff --git a/src/new file.ts b/src/new file.ts",
      "--- /dev/null",
      "+++ b/src/new file.ts\t",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
    ].join("\n");
    expect([...addedLines(diff)]).toEqual([
      ["src/a.ts", [3, 4, 11]],
      ["src/new file.ts", [1, 2]],
    ]);
  });

  it("reads a path git writes in C quotes", () => {
    const diff = ['+++ "b/src/a\\"b\\\\c\\tc\\303\\251.ts"', "@@ -0,0 +1 @@", "+one"].join("\n");
    expect([...addedLines(diff)]).toEqual([['src/a"b\\c\tcé.ts', [1]]]);
  });
});

describe("changedSources names every source file the pull request adds lines to", () => {
  const files: Record<string, string> = { "src/a.ts": "one\ntwo\nthree", "src/bin.ts": "a\0b\nc", "src/q\"x.ts": "q\nr" };
  const read = (path: string) => files[path];

  it("takes the diff's lines where it has hunks and the whole file where it has none", () => {
    const numstat = ["1\t0\tsrc/a.ts", "-\t-\tsrc/bin.ts", '2\t0\tsrc/q"x.ts', "0\t4\tsrc/gone-lines.ts", "3\t0\tdocs/a.md", ""].join("\0");
    const diff = ["+++ b/src/a.ts", "@@ -1,0 +2 @@", "+two", "Binary files a/src/bin.ts and b/src/bin.ts differ"].join("\n");
    expect(changedSources(numstat, diff, read)).toEqual([
      { path: "src/a.ts", head: files["src/a.ts"], added: [2] },
      { path: "src/bin.ts", head: files["src/bin.ts"], added: [1, 2] },
      { path: 'src/q"x.ts', head: files['src/q"x.ts'], added: [1, 2] },
    ]);
  });

  it("skips a file the head no longer holds", () => {
    expect(changedSources("1\t0\tsrc/none.ts\0", "", read)).toEqual([]);
  });
});

const BASE_CONFIG = `import conformance from "@yourfriendaaron/conformance/eslint";

export default [
  {
    // Build output and the fixtures, which break the rules on purpose.
    ignores: [
      "**/dist/**",
      "packages/*/test/fixtures/**",
    ],
  },
  conformance.configs.recommended,
  {
    files: ["packages/*/test/**/*.ts"],
    rules: {
      // Tests define through a helper the rule cannot see through.
      "actionspace/capability-descriptor-complete": ["error", { define: ["defineCapability"] }],
    },
  },
];
`;

function config(head: string | undefined, base: string | undefined = BASE_CONFIG, path = "eslint.config.js") {
  return checkLintConfig([{ path, base, head }]);
}

describe("the lint config is not edited to exempt a file", () => {
  it("passes an unchanged config and a reformatted one", () => {
    expect(config(BASE_CONFIG).ok).toBe(true);
    expect(config(BASE_CONFIG.replace(/\n {6}"/g, ' "').replace('["error", {', '[\n  "error", {')).ok).toBe(true);
  });

  it("recognises a lint config in any directory", () => {
    expect(isLintConfig("eslint.config.js")).toBe(true);
    expect(isLintConfig("apps/desk/eslint.config.mjs")).toBe(true);
    expect(isLintConfig("eslint.config.ts")).toBe(true);
    expect(isLintConfig("packages/conformance/src/eslint/index.ts")).toBe(false);
    expect(config("export default [{ ignores: ['x'] }];", "", "src/config.js").ok).toBe(true);
  });

  it.each([
    ['"actionspace/no-raw-env": "off"', "off"],
    ["'actionspace/no-raw-env': 'warn'", "warn"],
    ['"actionspace/no-raw-env": 0', "0"],
    ['"actionspace/no-raw-env": [1, { accessor: ["**/env.ts"] }]', "1"],
    ['"actionspace/no-raw-env": ["off"]', "off"],
  ])("fails a pack rule demoted with %s, comment or not", (setting, severity) => {
    const head = BASE_CONFIG.replace(
      "\n];",
      `\n  {\n    files: ["apps/desk/src/boot.ts"],\n    // Boot reads the environment before the accessor exists.\n    rules: { ${setting} },\n  },\n];`,
    );
    const verdict = config(head);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]?.message).toContain(`actionspace/no-raw-env is set to ${severity}`);
    expect(verdict.findings[0]?.where).toMatch(/^eslint\.config\.js:\d+$/);
    expect(verdict.report).toContain("WF-19");
  });

  it("fails options added beside an exempt warn, which owe the options their reason", () => {
    const base = 'export default [{ rules: { "actionspace/no-raw-env": "error" } }];\n';
    const head =
      'export default [\n  {\n    rules: {\n      "actionspace/no-raw-env": ["warn", { accessor: ["apps/desk/src/boot.ts"] }],\n    },\n  },\n];\n';
    const verdict = checkLintConfig([{ path: "eslint.config.js", base, head }], new Set(["actionspace/no-raw-env"]));
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]?.message).toContain("actionspace/no-raw-env gains options");
  });

  it("does not count a demotion the base already carried, or one in a comment", () => {
    const demoted = BASE_CONFIG.replace("\n];", '\n  { rules: { "actionspace/no-raw-env": "off" } },\n];');
    expect(config(demoted, demoted).ok).toBe(true);
    expect(config(BASE_CONFIG.replace("\n];", '\n  // never "actionspace/no-raw-env": "off"\n];')).ok).toBe(true);
  });

  it("fails an ignores entry added with no comment", () => {
    const head = BASE_CONFIG.replace("\n];", '\n  { ignores: ["apps/desk/src/legacy/**"] },\n];');
    const verdict = config(head);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.message).toContain('"apps/desk/src/legacy/**"');
    expect(config(BASE_CONFIG.replace("\n];", '\n  globalIgnores(["apps/desk/src/legacy/**"]),\n];')).ok).toBe(false);
  });

  it("passes an ignores entry whose reason sits on its line, above it, or above the key", () => {
    const onLine = '\n  { ignores: [\n    "**/generated/**", // codegen output, rebuilt by regen\n  ] },\n];';
    const above = '\n  { ignores: [\n    // codegen output, rebuilt by regen\n    "**/generated/**",\n  ] },\n];';
    const aboveKey = '\n  {\n    // codegen output, rebuilt by regen\n    ignores: ["**/generated/**"],\n  },\n];';
    for (const block of [onLine, above, aboveKey]) {
      expect(config(BASE_CONFIG.replace("\n];", block)).ok).toBe(true);
    }
    expect(config(BASE_CONFIG.replace('      "**/dist/**",\n', '      "**/dist/**",\n      "**/build/**",\n')).ok).toBe(true);
  });

  it("reads brackets inside an ignore pattern as text", () => {
    const head = BASE_CONFIG.replace("\n];", '\n  { ignores: ["apps/web/[id]/**", "apps/web/b]/**"] },\n];');
    expect(config(head).findings.map((f) => f.message.split('"')[1])).toEqual([
      "apps/web/[id]/**",
      "apps/web/b]/**",
    ]);
  });

  it("fails rule options added with no comment and passes them with one", () => {
    const bare =
      '\n  {\n    files: ["apps/desk/src/boot.ts"],\n    rules: {\n      "actionspace/no-raw-env": ["error", { accessor: ["apps/desk/src/boot.ts"] }],\n    },\n  },\n];';
    const verdict = config(BASE_CONFIG.replace("\n];", bare));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.message).toContain("actionspace/no-raw-env gains options");

    const reasoned = bare.replace(
      '      "actionspace/no-raw-env"',
      '      // Boot is the accessor for this app (`SEC-04`).\n      "actionspace/no-raw-env"',
    );
    expect(config(BASE_CONFIG.replace("\n];", reasoned)).ok).toBe(true);
  });

  it("fails options widened on a rule that already had some, and passes error with none", () => {
    const widened = BASE_CONFIG.replace(
      '      // Tests define through a helper the rule cannot see through.\n      "actionspace/capability-descriptor-complete": ["error", { define: ["defineCapability"] }],',
      '      "actionspace/capability-descriptor-complete": ["error", { define: ["defineCapability", "define"] }],',
    );
    expect(config(widened).ok).toBe(false);
    const plain = BASE_CONFIG.replace("\n];", '\n  { rules: { "actionspace/no-raw-env": ["error"], "actionspace/no-raw-console": "error" } },\n];');
    expect(config(plain).ok).toBe(true);
  });

  it("fails removing the recommended config, the plugin import, or the file", () => {
    const noRecommended = config(BASE_CONFIG.replace("  conformance.configs.recommended,\n", ""));
    expect(noRecommended.findings.map((f) => f.message)).toEqual([
      expect.stringContaining("recommended config is no longer applied"),
    ]);
    const commentedOut = config(BASE_CONFIG.replace("  conformance.configs.recommended,", "  // conformance.configs.recommended,"));
    expect(commentedOut.ok).toBe(false);
    const deleted = config(undefined);
    expect(deleted.findings).toHaveLength(2);
    expect(deleted.findings[0]?.where).toBe("eslint.config.js");
  });

  it("judges a config added in a subdirectory from nothing", () => {
    const verdict = config('export default [{ rules: { "actionspace/no-raw-env": "off" } }];', undefined, "apps/desk/eslint.config.js");
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.where).toBe("apps/desk/eslint.config.js:1");
  });
});

describe("a check-docs exemption is not added without its reason", () => {
  const PATH = "doctrine-local/departures.md";
  const file = (...body: string[]) => ["# Departures", "", "## Finished evidence", "", ...body, ""].join("\n");
  const departures = (head: string | undefined, base?: string, path = PATH) => checkLintConfig([{ path, base, head }]);

  it("is fed the departures file beside the lint configs", () => {
    expect(isGuardedConfig(PATH)).toBe(true);
    expect(isGuardedConfig("apps/desk/eslint.config.mjs")).toBe(true);
    expect(isGuardedConfig("docs/departures.md")).toBe(false);
    expect(isLintConfig(PATH)).toBe(false);
  });

  it("fails an entry added with no reason, in a new file or an existing one, and names the rule", () => {
    const added = departures(file("- `docs/research/`: the study notes.", "- `docs/spike.md`"), file("- `docs/research/`: the study notes."));
    expect(added.ok).toBe(false);
    expect(added.findings).toHaveLength(1);
    expect(added.findings[0]?.where).toBe(`${PATH}:6`);
    expect(added.findings[0]?.message).toContain('the finished-evidence entry "docs/spike.md" is added with no reason');
    expect(added.report).toContain("WF-19");
    expect(departures(file("- `docs/spike.md`: --")).findings.map((f) => f.where)).toEqual([`${PATH}:5`]);
    expect(departures(file("- `docs/spike.md` <!-- quoted by a record -->")).ok).toBe(false);
  });

  it("passes an entry with its reason, one the base carried, and a file removed", () => {
    expect(departures(file("- `docs/spike.md`: quoted by section in a decision record.")).ok).toBe(true);
    expect(departures(file("Why.", "", "- `docs/spike.md`"), file("- `docs/spike.md`")).ok).toBe(true);
    expect(departures(undefined, file("- `docs/spike.md`")).ok).toBe(true);
  });

  it("reads only what check-docs reads as an entry", () => {
    const unread = [
      "  - `docs/a.md`",
      "<!-- - `docs/a.md` -->",
      "<!--\n- `docs/a.md`\n-->",
      "```\n- `docs/a.md`\n```",
      "### Why\n\n- prose with `docs/a.md`",
      "## Other\n\n- `docs/a.md`",
    ];
    for (const body of unread) expect(departures(file(body)).ok).toBe(true);
    expect(departures("# Departures\n\n### Finished evidence\n\n- `docs/a.md`\n").ok).toBe(true);
    expect(departures(file("- `docs/a.md`"), undefined, "docs/departures.md").ok).toBe(true);
    expect(departures(file("### Why", "", "- `docs/a.md`")).ok).toBe(false);
  });
});

describe("a run names the guards it runs", () => {
  it("runs every guard when none is named", () => {
    expect(selectGuards([])).toEqual([
      "suppressions",
      "lint-config",
      "auto-confirm",
      "supply-chain",
      "destructive-scripts",
      "agent-baseline",
      "append-only-migrations",
    ]);
  });

  it("runs the named guards in running order, each once", () => {
    expect(selectGuards(["lint-config", "suppressions", "lint-config"])).toEqual(["suppressions", "lint-config"]);
  });

  it("refuses a name that is no guard", () => {
    expect(() => selectGuards(["suppressions", "hooks"])).toThrow("no guard is named 'hooks'");
  });

  it("refuses a removed guard by naming the release that removed it", () => {
    expect(() => selectGuards(["deploy-triggers"])).toThrow("the guard 'deploy-triggers' was removed in 11.0.0");
  });
});

describe("the pr-guards bin", () => {
  const BIN = fileURLToPath(new URL("../bin/pr-guards.mjs", import.meta.url));
  const run = (...args: string[]): { status: number | null; stderr: string } => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });

  // Fails if a removed name reaches the usage error, or runs, instead of naming its release.
  it("exits 2 naming 11.0.0 for a removed guard and for --dependency-scanner, with or without its value", () => {
    for (const args of [
      ["--base", "HEAD", "--head", "HEAD", "--guard", "deploy-triggers"],
      ["--base", "HEAD", "--head", "HEAD", "--dependency-scanner", "osv-scanner"],
      ["--base", "HEAD", "--head", "HEAD", "--dependency-scanner"],
    ]) {
      const result = run(...args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).toContain("was removed in 11.0.0");
    }
  });
});
