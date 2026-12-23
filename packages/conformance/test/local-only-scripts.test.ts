import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_ONLY_GUARD, checkLocalOnlyGuardCalled, checkLocalOnlyScripts, readScripts } from "../src/local-only-scripts.js";
import type { LocalOnlyScriptsInput } from "../src/local-only-scripts.js";
import * as devStack from "../../dev-stack/src/index.js";
import * as pack from "../src/index.js";
import { expectCites } from "./corpus.js";

const IMPORT = 'import { assertLocalOnly } from "@yourfriendaaron/dev-stack";';
const CALL = "assertLocalOnly({ manifest, databases: [process.env.KERNEL_DATABASE_URL] });";
const GUARD = `${IMPORT}\nconst manifest = { environment: "local" };\n${CALL}`;

const SEEDS = "await pool.query(`INSERT INTO identities (sub, purpose) VALUES ($1, $2)`, [sub, purpose]);";
const GRANTS = "await pool.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA desk TO desk_app`);";
const MINTS = "const token = await new SignJWT({ scope }).setProtectedHeader({ alg }).sign(key);";

const check = (files: Record<string, string>, options: Omit<LocalOnlyScriptsInput, "files"> = {}): ReturnType<typeof checkLocalOnlyScripts> =>
  checkLocalOnlyScripts({ files: new Map(Object.entries(files)), ...options });
const kinds = (verdict: ReturnType<typeof checkLocalOnlyScripts>): [string, string][] => verdict.findings.map((f) => [f.kind, f.script]);

describe("checkLocalOnlyScripts", () => {
  it("looks for the guard the dev-stack package exports, and stays off the pack's main entry", () => {
    expect(LOCAL_ONLY_GUARD.from).toBe("@yourfriendaaron/dev-stack");
    expect(typeof (devStack as Record<string, unknown>)[LOCAL_ONLY_GUARD.name]).toBe("function");
    expect(Object.keys(pack)).not.toContain("checkLocalOnlyScripts");
  });

  it.each([
    ["seed", SEEDS],
    ["grant", GRANTS],
    ["mint", MINTS],
  ])("fails an unguarded script that can %s, citing SEC-20", (act, body) => {
    const verdict = check({ "scripts/local.mjs": body });
    expect(verdict.ok).toBe(false);
    expect(kinds(verdict)).toEqual([["unguarded", "scripts/local.mjs"]]);
    expect(verdict.report).toContain(`reads as a script that can ${act} and neither makes the local-only guard call nor is listed`);
    expectCites(verdict.report, act, ["SEC-20"]);
  });

  it.each([
    ["seed", SEEDS],
    ["grant", GRANTS],
    ["mint", MINTS],
  ])("passes a script that can %s once it makes the guard call first", (_act, body) => {
    const verdict = check({ "scripts/local.mjs": `${GUARD}\n${body}` });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it.each([
    ["a call", "const x = runSeed();"],
    ["an await", "const x = await seed();"],
    ["a new", "const x = new Pool(config);"],
    ["a tagged template", "const x = sql`INSERT INTO identities VALUES ('x')`;"],
  ])("fails a script whose pre-guard declaration runs %s", (_label, declaration) => {
    const verdict = check({ "scripts/local.mjs": `${IMPORT}\n${declaration}\n${CALL}\n${SEEDS}` });
    expect(kinds(verdict)).toEqual([["unguarded", "scripts/local.mjs"]]);
  });

  it("passes a script whose pre-guard declarations run nothing", () => {
    const verdict = check({ "scripts/local.mjs": `${IMPORT}\nconst manifest = { environment: "local" };\nconst names = ["a"];\n${CALL}\n${SEEDS}` });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it.each([
    ["a class with a static block", "class Pool { static { seed(); } }"],
    ["a class with a static initializer that runs", "class Pool { static pool = seed(); }"],
    ["a class with a computed member name", "class Pool { [seed()]() {} }"],
    ["a class whose extends clause runs", "class Pool extends seed() {}"],
    ["a class with a decorated method parameter", "class Pool { m(@seed() p) {} }"],
  ])("fails a script whose pre-guard declaration runs %s", (_label, declaration) => {
    const verdict = check({ "scripts/local.mjs": `${IMPORT}\n${declaration}\n${CALL}\n${SEEDS}` });
    expect(kinds(verdict)).toEqual([["unguarded", "scripts/local.mjs"]]);
  });

  it("fails a script whose pre-guard declaration is a decorated class", () => {
    const verdict = check({ "scripts/local.mts": `${IMPORT}\n@sealed\nclass Pool {}\n${CALL}\n${SEEDS}` });
    expect(kinds(verdict)).toEqual([["unguarded", "scripts/local.mts"]]);
  });

  it("passes a class whose static members run nothing", () => {
    const verdict = check({
      "scripts/local.mjs": `${IMPORT}\nclass Pool { static kind = "db"; method() { seed(); } }\n${CALL}\n${SEEDS}`,
    });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it("fails a script that neither makes the call nor is listed, whatever it reads as", () => {
    const verdict = check({ "scripts/tidy.mjs": "await seedEverything(pool);", "scripts/run.sh": "node dist/seed.js" });
    expect(kinds(verdict)).toEqual([
      ["unguarded", "scripts/run.sh"],
      ["unguarded", "scripts/tidy.mjs"],
    ]);
    expect(verdict.findings[0]?.message).toContain("is not a module that can call assertLocalOnly");
  });

  it.each([
    ["after the write", `${IMPORT}\n${SEEDS}\n${CALL}`],
    ["inside a function never invoked", `${IMPORT}\nfunction guard() {\n  ${CALL}\n}\n${SEEDS}`],
    ["on a dead branch", `${IMPORT}\nif (false) ${CALL}\n${SEEDS}`],
    ["only inside a string", `${IMPORT}\nconst usage = "assertLocalOnly({ manifest, databases })";\n${SEEDS}`],
    ["with its import inside one template string", `const text = \`\n${IMPORT}\n${CALL}\n\`;\n${SEEDS}`],
    ["inside a try that swallows the refusal", `${IMPORT}\ntry {\n  ${CALL}\n} catch {}\n${SEEDS}`],
    ["on a block-shadowed binding", `${IMPORT}\n{\n  const assertLocalOnly = () => {};\n  ${CALL}\n}\n${SEEDS}`],
    ["inside a comment", `// ${IMPORT}\n/* ${CALL} */\n${SEEDS}`],
    ["never called", `${IMPORT}\n${SEEDS}`],
    ["bound from another module", `import { assertLocalOnly } from "./guard.mjs";\n${CALL}\n${SEEDS}`],
    ["as a method of another object", `${IMPORT}\nhelpers.${CALL}\n${SEEDS}`],
    ["bound by a type-only import", `import type { assertLocalOnly } from "@yourfriendaaron/dev-stack";\n${CALL}\n${SEEDS}`],
    ["bound by a reassignable require", `let { assertLocalOnly } = require("@yourfriendaaron/dev-stack");\n${CALL}\n${SEEDS}`],
    ["with no manifest named", `${IMPORT}\nassertLocalOnly({ databases: [url] });\n${SEEDS}`],
    ["with no databases named", `${IMPORT}\nassertLocalOnly({ manifest });\n${SEEDS}`],
    ["with a target the check cannot read", `${IMPORT}\nassertLocalOnly(target);\n${SEEDS}`],
  ])("does not take a guard call %s for the guard", (_form, text) => {
    expect(kinds(check({ "scripts/seed.mjs": text }))).toEqual([["unguarded", "scripts/seed.mjs"]]);
  });

  it.each([
    ["an aliased named import", `import { assertLocalOnly as localOnly } from "@yourfriendaaron/dev-stack";\nlocalOnly({ manifest, databases });\n${SEEDS}`, "seed.mjs"],
    ["a default import beside the named one", `import devStack, { assertLocalOnly } from "@yourfriendaaron/dev-stack";\n${CALL}\n${SEEDS}`, "seed.mjs"],
    ["a namespace import", `import * as devStack from "@yourfriendaaron/dev-stack";\ndevStack.${CALL}\n${SEEDS}`, "seed.mts"],
    ["a destructured require", `"use strict";\nconst { assertLocalOnly } = require("@yourfriendaaron/dev-stack");\n${CALL}\n${SEEDS}`, "seed.cjs"],
    ["a required namespace", `const devStack = require("@yourfriendaaron/dev-stack");\ndevStack.${CALL}\n${SEEDS}`, "seed.cjs"],
    ["a glob in a string", `${IMPORT}\n${CALL}\nconst sql = glob("migrations/*.sql");\nconst fixtures = glob("fixtures/*/x");\n${SEEDS}`, "seed.mjs"],
  ])("takes the guard bound by %s", (_form, text, name) => {
    const verdict = check({ [`scripts/${name}`]: text });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  describe("a guardedIn entry", () => {
    const helper = `${GUARD}\nexport const pool = connect(process.env.KERNEL_DATABASE_URL);`;
    const guardedIn = [{ script: "scripts/seed.mts", module: "scripts/lib/local.mts" }];

    it("passes a script that statically imports a module making the guard call", () => {
      const files = { "scripts/seed.mts": `import { pool } from "./lib/local.mjs";\n${SEEDS}`, "scripts/lib/local.mts": helper };
      expect(kinds(check(files))).toEqual([["unguarded", "scripts/seed.mts"]]);
      const verdict = check(files, { guardedIn });
      expect(verdict.ok, verdict.report).toBe(true);
    });

    it("passes a require of the module only ahead of the script's first act", () => {
      const entry = [{ script: "scripts/seed.cjs", module: "scripts/lib/local.cjs" }];
      const module = `const { assertLocalOnly } = require("@yourfriendaaron/dev-stack");\n${CALL}`;
      const first = { "scripts/seed.cjs": `const { pool } = require("./lib/local.cjs");\n${SEEDS}`, "scripts/lib/local.cjs": module };
      expect(check(first, { guardedIn: entry }).ok).toBe(true);
      const late = { ...first, "scripts/seed.cjs": `${SEEDS}\nrequire("./lib/local.cjs");` };
      expect(kinds(check(late, { guardedIn: entry }))).toEqual([["unguarded", "scripts/seed.cjs"]]);
    });

    it("does not take a require after a class static block as loading the module first", () => {
      const entry = [{ script: "scripts/seed.cjs", module: "scripts/lib/local.cjs" }];
      const module = `const { assertLocalOnly } = require("@yourfriendaaron/dev-stack");\n${CALL}`;
      const files = {
        "scripts/seed.cjs": `class Boot { static { connect(); } }\nconst { pool } = require("./lib/local.cjs");\n${SEEDS}`,
        "scripts/lib/local.cjs": module,
      };
      expect(kinds(check(files, { guardedIn: entry }))).toEqual([["unguarded", "scripts/seed.cjs"]]);
    });

    it("fails when the module does not make the call first, is not loaded, or is not read", () => {
      const script = `import { pool } from "./lib/local.mjs";\n${SEEDS}`;
      const wrapped = `${IMPORT}\nexport function guard() {\n  ${CALL}\n}`;
      const unmade = check({ "scripts/seed.mts": script, "scripts/lib/local.mts": wrapped }, { guardedIn });
      expect(kinds(unmade)).toEqual([
        ["unguarded", "scripts/lib/local.mts"],
        ["unguarded", "scripts/seed.mts"],
      ]);
      expect(unmade.findings[1]?.message).toContain("which does not make the assertLocalOnly");
      const unloaded = check({ "scripts/seed.mts": SEEDS, "scripts/lib/local.mts": helper }, { guardedIn });
      expect(unloaded.findings.map((f) => f.message.includes("does not load it"))).toEqual([true]);
      expect(kinds(check({ "scripts/seed.mts": script }, { guardedIn }))).toEqual([["unguarded", "scripts/seed.mts"]]);
    });

    it("fails as stale for a script that makes the call itself, is also in notOwed, or is not read", () => {
      const verdict = check(
        { "scripts/seed.mts": `${GUARD}\n${SEEDS}`, "scripts/lib/local.mts": helper, "scripts/other.mts": `import "./lib/local.mjs";\n${SEEDS}` },
        {
          guardedIn: [...guardedIn, { script: "scripts/other.mts", module: "scripts/lib/local.mts" }, { script: "scripts/gone.mts", module: "scripts/lib/local.mts" }],
          notOwed: [{ script: "scripts/other.mts", reason: "also listed" }],
        },
      );
      expect(kinds(verdict)).toEqual([
        ["stale_entry", "scripts/other.mts"],
        ["stale_entry", "scripts/seed.mts"],
        ["stale_entry", "scripts/gone.mts"],
      ]);
    });
  });

  it("passes a listed script that reads as none of the acts", () => {
    const verdict = check(
      { "scripts/write-snapshot.mjs": "writeFileSync(target, JSON.stringify(registry));" },
      { notOwed: [{ script: "scripts/write-snapshot.mjs", reason: "writes the registry snapshot file; opens no database" }] },
    );
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.report).toBe("Every script makes the local-only guard call or is listed.");
  });

  it.each([
    ["seed", SEEDS],
    ["grant", GRANTS],
    ["mint", MINTS],
  ])("fails a listed script that can %s", (act, body) => {
    const verdict = check({ "scripts/fixture.mjs": body }, { notOwed: [{ script: "scripts/fixture.mjs", reason: "a fixture" }] });
    expect(verdict.findings.map((f) => f.kind)).toEqual(["listed_acts"]);
    expect(verdict.report).toContain(`reads as a script that can ${act}`);
    expectCites(verdict.report, act, ["SEC-20"]);
  });

  it("reads a listed script's strings and not its comments, whatever a string holds", () => {
    const notOwed = [{ script: "scripts/report.mjs", reason: "prints a report" }];
    const commented = "// SELECT only: never INSERT INTO anything here.\n/* GRANT ALL ON x TO y */\nprint(rows);";
    expect(check({ "scripts/report.mjs": commented }, { notOwed }).ok).toBe(true);
    const hidden = `const a = glob("migrations/*.sql");\n${SEEDS}\nconst b = glob("fixtures/*/x");`;
    expect(check({ "scripts/report.mjs": hidden }, { notOwed }).findings.map((f) => f.kind)).toEqual(["listed_acts"]);
    const url = `const base = "http://127.0.0.1:8080"; ${SEEDS}`;
    expect(check({ "scripts/report.mjs": url }, { notOwed }).findings.map((f) => f.kind)).toEqual(["listed_acts"]);
  });

  it("lets an entry name the act whose signal matched other text, and only that act", () => {
    const files = { "scripts/migrate.mjs": "await owner.query(`GRANT SELECT ON desk.rooms TO desk_runtime`);" };
    const entry = { script: "scripts/migrate.mjs", reason: "the migration command; the matched text is a role grant (DATA-05)" };
    expect(check(files, { notOwed: [entry] }).findings.map((f) => f.kind)).toEqual(["listed_acts"]);
    expect(check(files, { notOwed: [{ ...entry, ignores: ["grant"] }] }).ok).toBe(true);
    const stale = check(files, { notOwed: [{ ...entry, ignores: ["grant", "mint"] }] });
    expect(stale.findings.map((f) => [f.kind, f.message.includes("ignores mint")])).toEqual([["stale_entry", true]]);
    expect(check({ "scripts/migrate.mjs": `${files["scripts/migrate.mjs"]}\n${MINTS}` }, { notOwed: [{ ...entry, ignores: ["grant"] }] }).ok).toBe(false);
  });

  it("reads no file that is not a script, and holds a shell, SQL or shebang file to an entry", () => {
    const prose = "Run this to INSERT INTO identities and GRANT ALL ON desk TO admin.";
    const files = {
      "scripts/README.md": prose,
      "scripts/fixtures/rows.json": JSON.stringify({ note: prose }),
      "scripts/NOTES": prose,
      "scripts/seed.sql": "INSERT INTO identities VALUES ('admin');",
      "scripts/run.sh": "psql -f seed.sql",
      "scripts/tool": "#!/usr/bin/env node\nconsole.log(1);",
    };
    expect(kinds(check(files))).toEqual([
      ["unguarded", "scripts/run.sh"],
      ["unguarded", "scripts/seed.sql"],
      ["unguarded", "scripts/tool"],
    ]);
    expect(kinds(check(files, { notOwed: [{ script: "scripts/README.md", reason: "prose" }] }))).toContainEqual(["stale_entry", "scripts/README.md"]);
  });

  it("fails an entry with no reason, for no script, or for a guarded script", () => {
    const verdict = check(
      { "scripts/a.mjs": "print(1);", "scripts/b.mjs": `${GUARD}\n${SEEDS}` },
      {
        notOwed: [
          { script: "scripts/a.mjs", reason: " " },
          { script: "scripts/b.mjs", reason: "guarded as well" },
          { script: "scripts/gone.mjs", reason: "removed" },
        ],
      },
    );
    expect(kinds(verdict)).toEqual([
      ["no_reason", "scripts/a.mjs"],
      ["stale_entry", "scripts/b.mjs"],
      ["stale_entry", "scripts/gone.mjs"],
    ]);
  });

  describe("a fixtureDirs entry", () => {
    const body = `${SEEDS}\n${MINTS}`;
    const reason = "boots the fixture kernel against an in-process database and binds loopback only";
    const fixtureDirs = [{ dir: "scripts/fixtures/", reason }];

    it("passes every script under its directory that has no entry of its own, and names them in the summary", () => {
      const verdict = check({ "scripts/fixtures/boot.mjs": body, "scripts/fixtures/deep/seed.mjs": body }, { fixtureDirs });
      expect(verdict.ok, verdict.report).toBe(true);
      expect(verdict.report).toBe(
        "Every script makes the local-only guard call or is listed. Listed as fixtures: scripts/fixtures/boot.mjs, scripts/fixtures/deep/seed.mjs.",
      );
    });

    it("still holds a script outside the directory, and a sibling sharing its prefix", () => {
      const verdict = check({ "scripts/fixtures/boot.mjs": body, "scripts/fixtures-old/seed.mjs": body, "scripts/seed.mjs": body }, { fixtureDirs });
      expect(kinds(verdict)).toEqual([
        ["unguarded", "scripts/fixtures-old/seed.mjs"],
        ["unguarded", "scripts/seed.mjs"],
      ]);
    });

    it("leaves a script's own notOwed entry to be read as one", () => {
      const verdict = check(
        { "scripts/fixtures/boot.mjs": body },
        { fixtureDirs, notOwed: [{ script: "scripts/fixtures/boot.mjs", reason: "reads only" }] },
      );
      expect(kinds(verdict)).toEqual([["listed_acts", "scripts/fixtures/boot.mjs"]]);
    });

    it("fails an entry with no reason, and one whose directory holds no script read", () => {
      const verdict = check(
        { "scripts/fixtures/boot.mjs": body, "scripts/notes/README.md": "# notes" },
        { fixtureDirs: [{ dir: "scripts/fixtures", reason: " " }, { dir: "scripts/notes", reason }, { dir: "scripts/gone", reason }] },
      );
      expect(kinds(verdict)).toEqual([
        ["no_reason", "scripts/fixtures"],
        ["stale_entry", "scripts/notes"],
        ["stale_entry", "scripts/gone"],
      ]);
    });
  });

  describe("a fixture entry", () => {
    const body = `${SEEDS}\n${MINTS}`;
    const reason = "boots its own in-process database and binds loopback only";
    const fixture = [{ script: "scripts/boot.mjs", reason }];

    it("passes a script that seeds and mints, with no ignores, and names it in the summary", () => {
      const verdict = check({ "scripts/boot.mjs": body }, { fixture });
      expect(verdict.ok, verdict.report).toBe(true);
      expect(verdict.report).toBe("Every script makes the local-only guard call or is listed. Listed as fixtures: scripts/boot.mjs.");
    });

    it("fails the same script unlisted, citing SEC-20", () => {
      const verdict = check({ "scripts/boot.mjs": body });
      expect(kinds(verdict)).toEqual([["unguarded", "scripts/boot.mjs"]]);
      expect(verdict.report).toContain("fixture");
      expectCites(verdict.report, "fixture", ["SEC-20"]);
    });

    it("fails an entry with no reason, for no script, or in more than one state", () => {
      const verdict = check(
        {
          "scripts/blank.mjs": body,
          "scripts/boot.mjs": body,
          "scripts/via.mjs": 'import "./guard.mjs";',
          "scripts/guard.mjs": GUARD,
          "scripts/own.mjs": `${GUARD}\n${body}`,
        },
        {
          fixture: [
            { script: "scripts/blank.mjs", reason: " " },
            { script: "scripts/boot.mjs", reason },
            { script: "scripts/via.mjs", reason },
            { script: "scripts/own.mjs", reason },
            { script: "scripts/gone.mjs", reason },
          ],
          notOwed: [{ script: "scripts/boot.mjs", reason: "none" }],
          guardedIn: [{ script: "scripts/via.mjs", module: "scripts/guard.mjs" }],
        },
      );
      expect(kinds(verdict)).toEqual([
        ["no_reason", "scripts/blank.mjs"],
        ["stale_entry", "scripts/boot.mjs"],
        ["stale_entry", "scripts/own.mjs"],
        ["stale_entry", "scripts/via.mjs"],
        ["stale_entry", "scripts/gone.mjs"],
      ]);
    });
  });

  it("reads an app's own signals beside the defaults", () => {
    const files = { "scripts/fixture.mjs": "await provisionTenant(pool);" };
    const notOwed = [{ script: "scripts/fixture.mjs", reason: "a fixture" }];
    expect(check(files, { notOwed }).ok).toBe(true);
    const verdict = check(files, { notOwed, signals: [{ act: "seed", pattern: /\bprovisionTenant\s*\(/ }] });
    expect(verdict.findings.map((f) => f.kind)).toEqual(["listed_acts"]);
  });
});

describe("readScripts", () => {
  const scratch = mkdtempSync(join(tmpdir(), "local-only-scripts-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("reads every file under the directory but declarations and node_modules, and nothing from an absent one", () => {
    mkdirSync(join(scratch, "scripts/local/node_modules/pkg"), { recursive: true });
    writeFileSync(join(scratch, "scripts/seed.mjs"), "a");
    writeFileSync(join(scratch, "scripts/local/run.sh"), "b");
    writeFileSync(join(scratch, "scripts/local/tables.d.mts"), "c");
    writeFileSync(join(scratch, "scripts/local/node_modules/pkg/index.js"), "d");
    expect([...readScripts(join(scratch, "scripts"), "scripts")].sort()).toEqual([
      ["scripts/local/run.sh", "b"],
      ["scripts/seed.mjs", "a"],
    ]);
    expect([...readScripts(`${join(scratch, "scripts")}/`).keys()].sort()).toEqual(["local/run.sh", "seed.mjs"]);
    expect(readScripts(join(scratch, "absent")).size).toBe(0);
  });
});

describe("checkLocalOnlyGuardCalled", () => {
  const REQUIRE = 'const { assertLocalOnly } = require("@yourfriendaaron/dev-stack");';
  const called = (text: string, script = "scripts/seed.cjs"): string[] =>
    checkLocalOnlyGuardCalled({ files: new Map([[script, text]]) }).findings.map((finding) => finding.message);

  it.each([
    ["never calls it", `${REQUIRE}\n${SEEDS}`],
    ["calls it after the first act", `${REQUIRE}\n${SEEDS}\n${CALL}`],
    ["binds the whole package and calls nothing", `const devStack = require("@yourfriendaaron/dev-stack");\n${SEEDS}`],
    ["acts in the declaration that binds it", `const { assertLocalOnly } = require("@yourfriendaaron/dev-stack"), pool = connect();\n${CALL}\n${SEEDS}`],
  ])("fails a script that requires the guard's package and %s", (label, text) => {
    expect(check({ "scripts/seed.cjs": text }).ok).toBe(true);
    const [message, ...rest] = called(text);
    expect(rest).toEqual([]);
    expect(message).toContain("does not call assertLocalOnly before its first statement");
    expectCites(message ?? "", label, ["SEC-20"]);
  });

  it.each(["[]", "([])", "[] as const"])("fails a guard call whose databases is %s, which the guard refuses at run time", (databases) => {
    const messages = called(`${IMPORT}\nassertLocalOnly({ manifest, databases: ${databases} });\n${SEEDS}`, "scripts/seed.mts");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("calls assertLocalOnly with an empty databases list");
  });

  it.each([
    ["the call after the require", `${REQUIRE}\n${CALL}\n${SEEDS}`],
    ["a script that opens no database", `${REQUIRE}\nassertLocalOnly({ manifest, databases: "none" });\n${MINTS}`],
    ["a list held in a variable", `${REQUIRE}\nassertLocalOnly({ manifest, databases });\n${SEEDS}`],
    ["a script checkLocalOnlyScripts already fails", SEEDS],
  ])("says nothing of %s", (_label, text) => {
    expect(called(text)).toEqual([]);
  });

  it("reads an app's scripts and each directory the scripts option names", async () => {
    const text = `${REQUIRE}\n${SEEDS}`;
    const tree = pack.repositoryTree({ "apps/desk/scripts/seed.cjs": text, "tools/seed.cjs": text });
    const verdict = await pack.checkRepository(tree, { today: "2026-10-11", scripts: { directories: ["tools"] } });
    expect(verdict.findings.filter((finding) => finding.check === "checkLocalOnlyGuardCalled").map((finding) => finding.app)).toEqual(["desk", "scripts"]);
  });
});
