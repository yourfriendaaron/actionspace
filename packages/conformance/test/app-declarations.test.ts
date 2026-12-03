/**
 * The app declaration (`ARCH-26`): discovery validates and orders
 * `apps/<app>/app.json`, and the three repository checks hold every app
 * declared and no shared file naming one.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_DECLARATION_JSON_SCHEMA,
  AppDeclarationError,
  AppDeclarationSchema,
  checkAppDeclarations,
  checkAppsDeclared,
  checkRepository,
  checkSharedFilesNameNoApp,
  discoverApps,
  readAppDeclarations,
  readRepository,
  readSharedFiles,
  repositoryTree,
} from "../src/index.js";

const kernel = { name: "kernel", kind: "kernel", label: "Kernel", local: { port: 3001 }, production: { origin: "https://kernel.acme.example", deploy: true }, database: "kernel" };
const notes = { name: "notes", kind: "app", label: "Notes", local: { port: 3002, stack: "dev/stack.js" }, production: { origin: "https://notes.acme.example", deploy: true }, database: "notes" };
const ledgerBook = { name: "ledger-book", kind: "app", label: "Ledger", local: { port: 3003 }, production: { origin: "https://ledger.acme.example", deploy: false }, database: "ledger_book", dependsOn: ["notes"] };

const declarations = (...apps: Record<string, unknown>[]): Record<string, string> =>
  Object.fromEntries(apps.map((app) => [`apps/${String(app["name"])}/app.json`, JSON.stringify(app)]));

const read = (files: Record<string, string>) => {
  const tree = repositoryTree(files);
  return readAppDeclarations({ root: "/r", directories: [...new Set(Object.keys(files).filter((p) => p.startsWith("apps/")).map((p) => p.split("/")[1] ?? ""))], file: (p) => tree.files.get(p) });
};

describe("readAppDeclarations", () => {
  it("orders each app after what it depends on, the kernel first, and applies the defaults", () => {
    const { apps, failures } = read(declarations(ledgerBook, notes, kernel));
    expect(failures).toEqual([]);
    expect(apps.map((app) => app.name)).toEqual(["kernel", "notes", "ledger-book"]);
    expect(apps[1]).toMatchObject({ path: "apps/notes", directory: "/r/apps/notes", production: { deploy: true }, dependsOn: [], extensions: {}, local: { port: 3002, stack: "dev/stack.js" } });
    expect(apps[2]?.production.deploy).toBe(false);
  });

  it.each([
    ["a missing declaration", { ...declarations(kernel), "apps/notes/README.md": "" }, "apps/notes/app.json", /missing/],
    ["a file that is not JSON", { ...declarations(kernel), "apps/notes/app.json": "{" }, "apps/notes/app.json", /not JSON/],
    ["an unknown field", declarations(kernel, { ...notes, prot: 1 }), "apps/notes/app.json", /prot/],
    ["an unknown nested field", declarations(kernel, { ...notes, local: { port: 3002, prot: 1 } }), "apps/notes/app.json", /local/],
    ["a name that is not its directory's", { ...declarations(kernel), "apps/notes/app.json": JSON.stringify({ ...notes, name: "other" }) }, "apps/notes/app.json", /not its directory/],
    ["a local.stack outside the app", declarations(kernel, { ...notes, local: { port: 3002, stack: "../kernel/x.js" } }), "apps/notes/app.json", /inside the app/],
    ["an origin with a path", declarations(kernel, { ...notes, production: { origin: "https://notes.acme.example/x", deploy: true } }), "apps/notes/app.json", /production\.origin/],
    ["an origin with the default port", declarations(kernel, { ...notes, production: { origin: "https://notes.acme.example:443", deploy: true } }), "apps/notes/app.json", /production\.origin/],
    ["an origin with a port out of range", declarations(kernel, { ...notes, production: { origin: "https://notes.acme.example:99999", deploy: true } }), "apps/notes/app.json", /production\.origin/],
    ["no production.deploy", declarations(kernel, { ...notes, production: { origin: notes.production.origin } }), "apps/notes/app.json", /production\.deploy/],
    ["a kernel declared not to deploy", declarations({ ...kernel, production: { ...kernel.production, deploy: false } }, notes), "apps/kernel/app.json", /kernel is always in production/],
    ["a name with a doubled hyphen", { ...declarations(kernel), "apps/notes--x/app.json": JSON.stringify({ ...notes, name: "notes--x" }) }, "apps/notes--x/app.json", /name/],
    ["a name ending in a hyphen", { ...declarations(kernel), "apps/notes-/app.json": JSON.stringify({ ...notes, name: "notes-" }) }, "apps/notes-/app.json", /name/],
    ["a name past 40 characters", { ...declarations(kernel), [`apps/${"n".repeat(41)}/app.json`]: JSON.stringify({ ...notes, name: "n".repeat(41) }) }, `apps/${"n".repeat(41)}/app.json`, /name/],
    ["a database past 63 bytes", declarations(kernel, { ...notes, database: "n".repeat(64) }), "apps/notes/app.json", /database/],
    ["a duplicate port", declarations(kernel, { ...notes, local: { port: 3001 } }), "apps/notes/app.json", /local\.port 3001 is also kernel's/],
    ["a duplicate origin", declarations(kernel, { ...notes, production: { origin: kernel.production.origin, deploy: true } }), "apps/notes/app.json", /production\.origin/],
    ["a production host another origin holds on another port", declarations(kernel, { ...notes, production: { origin: "https://kernel.acme.example:8443", deploy: true } }), "apps/notes/app.json", /production\.origin's host kernel\.acme\.example is also kernel's/],
    ["a production host ending in a dot", declarations(kernel, { ...notes, production: { origin: "https://notes.acme.example.", deploy: true } }), "apps/notes/app.json", /ends its host with a dot/],
    ["a kernel declaration not named kernel", { "apps/core/app.json": JSON.stringify({ ...kernel, name: "core" }), ...declarations(notes) }, "apps/core/app.json", /the kernel's identifier is "kernel"/],
    ["an app named kernel", { "apps/kernel/app.json": JSON.stringify({ ...notes, name: "kernel" }), "apps/core/app.json": JSON.stringify({ ...kernel, name: "core" }) }, "apps/kernel/app.json", /an app is named "kernel"/],
    ["a duplicate database", declarations(kernel, { ...notes, database: "kernel" }), "apps/notes/app.json", /database kernel/],
    ["a dependsOn naming no app", declarations(kernel, { ...notes, dependsOn: ["billing"] }), "apps/notes/app.json", /"billing"/],
    ["a cycle", declarations(kernel, { ...notes, dependsOn: ["ledger-book"] }, ledgerBook), "apps/*/app.json", /cycle among notes, ledger-book|cycle among ledger-book, notes/],
    ["no kernel", declarations(notes), "apps/*/app.json", /no declaration is kind "kernel"/],
    ["an agent surface on the kernel's declaration", declarations({ ...kernel, agent: { path: "/mcp" } }, notes), "apps/kernel/app.json", /agent is on the kernel's declaration/],
    ["an agent path with a dot-dot segment", declarations(kernel, { ...notes, agent: { path: "/../admin" } }), "apps/notes/app.json", /agent/],
    ["a connector named as another app", declarations(kernel, { ...notes, agent: { path: "/mcp", connector: {} } }, { ...notes, name: "notes-connector", local: { port: 3009 }, production: { origin: "https://nc.acme.example", deploy: true }, database: "nc" }), "apps/notes/app.json", /also an app's name/],
    ["a connector redirect on another app's host", declarations(kernel, { ...notes, agent: { path: "/mcp", connector: { redirectUris: { production: ["https://kernel.acme.example/cb"] } } } }), "apps/notes/app.json", /on kernel's host/],
    ["a connector redirect on another app's host ending in a dot", declarations(kernel, { ...notes, agent: { path: "/mcp", connector: { redirectUris: { production: ["https://kernel.acme.example./cb"] } } } }), "apps/notes/app.json", /on kernel's host/],
    ["a local connector redirect on another app's port", declarations(kernel, { ...notes, agent: { path: "/mcp", connector: { redirectUris: { local: ["http://localhost:3001/cb"] } } } }), "apps/notes/app.json", /on kernel's local port/],
    ["a connector redirect that is not a URL", declarations(kernel, { ...notes, agent: { path: "/mcp", connector: { redirectUris: { local: ["not a url"] } } } }), "apps/notes/app.json", /not a URL/],
    ["a second kernel", declarations(kernel, { ...notes, kind: "kernel" }), "apps/notes/app.json", /the kernel's identifier is "kernel"/],
  ])("refuses %s, naming the file", (_, files, file, message) => {
    const { failures } = read(files);
    expect(failures.some((failure) => failure.file === file && message.test(failure.message)), JSON.stringify(failures)).toBe(true);
  });

  it("is the schema the exported JSON Schema states", () => {
    expect(APP_DECLARATION_JSON_SCHEMA).toMatchObject({ type: "object", additionalProperties: false, required: ["name", "kind", "label", "local", "production", "database"] });
    expect(AppDeclarationSchema.safeParse(notes).success).toBe(true);
    expect(AppDeclarationSchema.safeParse({ ...notes, $schema: "./app.schema.json" }).success).toBe(true);
    expect(APP_DECLARATION_JSON_SCHEMA).toMatchObject({ properties: { $schema: { type: "string" }, production: { required: ["origin", "deploy"] } } });
  });

  it("accepts templates/app.template.json once its placeholders are filled", () => {
    const template = readFileSync(fileURLToPath(new URL("../../../templates/app.template.json", import.meta.url)), "utf8");
    const filled = template.replaceAll("<app_database>", "notes").replaceAll("<App label>", "Notes").replaceAll("<app>", "notes");
    expect(AppDeclarationSchema.safeParse(JSON.parse(filled)).success).toBe(true);
  });
});

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const onDisk = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "app-declarations-"));
  temporary.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

describe("discoverApps", () => {
  it("reads the declarations from disk in order", () => {
    const root = onDisk(declarations(notes, kernel));
    expect(discoverApps(root).map((app) => [app.name, app.directory])).toEqual([
      ["kernel", join(root, "apps/kernel")],
      ["notes", join(root, "apps/notes")],
    ]);
  });

  it("throws naming every failure", () => {
    const root = onDisk({ ...declarations(kernel), "apps/notes/src/x.ts": "" });
    expect(() => discoverApps(root)).toThrow(AppDeclarationError);
    expect(() => discoverApps(root)).toThrow(/apps\/notes\/app\.json: missing/);
  });

  it("declares nothing without apps/", () => {
    expect(discoverApps(onDisk({ "README.md": "" }))).toEqual([]);
  });

  it("skips a directory holding only output, such as a removed app's node_modules", () => {
    const root = onDisk({
      ...declarations(kernel, notes),
      "apps/old/node_modules/x/index.js": "",
      "apps/old/dist/a.js": "",
      "apps/old/build/b.js": "",
      "apps/old/coverage/lcov.info": "",
      "apps/old/tsconfig.tsbuildinfo": "",
      "apps/old/.turbo/log": "",
      "apps/old/lib/.cache/c": "",
    });
    mkdirSync(join(root, "apps/old/src"));
    expect(discoverApps(root).map((app) => app.name)).toEqual(["kernel", "notes"]);
    const tree = readRepository(root);
    expect([...checkAppDeclarations(tree).findings, ...checkAppsDeclared(tree).findings]).toEqual([]);
  });

  it("counts a directory as an app on disk and in the tree alike once one file is not output", () => {
    const root = onDisk({ ...declarations(kernel, notes), "apps/old/node_modules/x/index.js": "", "apps/old/lib/index.ts": "" });
    expect(() => discoverApps(root)).toThrow(/apps\/old\/app\.json: missing/);
    const tree = readRepository(root);
    expect(checkAppDeclarations(tree).findings.map((finding) => finding.message).join("\n")).toMatch(/apps\/old\/app\.json: missing|missing/);
  });

  it("imports nothing but zod and Node's builtins, from the runtime package, so a deployed kernel loads it without the checks' tooling", () => {
    // A relative import is followed: what it imports is what the deployed kernel loads too.
    const src = new URL("../../capability/src/", import.meta.url);
    const outside: string[] = [];
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(fileURLToPath(new URL(file, src)), "utf8");
      for (const match of source.matchAll(/^(?:import|export) .* from "([^"]+)";$/gm)) {
        const from = match[1] ?? "";
        if (from.startsWith("./")) walk(from.replace(/\.js$/, ".ts"));
        else if (from !== "zod" && !from.startsWith("node:")) outside.push(`${file}: ${from}`);
      }
    };
    walk("app-declarations.ts");
    expect(outside).toEqual([]);
    const exported = (JSON.parse(readFileSync(fileURLToPath(new URL("../../capability/package.json", import.meta.url)), "utf8")) as { exports: Record<string, { default: string }> }).exports;
    expect(exported["./app-declarations"]?.default).toBe("./dist/app-declarations.js");
  });
});

describe("the declaration checks", () => {
  it("warns through checkAppsDeclared while no app is declared, and leaves checkAppDeclarations quiet", () => {
    const tree = repositoryTree({ "apps/kernel/src/x.ts": "", "apps/notes/src/x.ts": "" });
    expect(checkAppDeclarations(tree).findings).toEqual([]);
    expect(checkAppsDeclared(tree).findings.map((f) => f.app)).toEqual(["kernel", "notes"]);
  });

  it("refuses a missing or invalid declaration once one app is declared", () => {
    const tree = repositoryTree({ ...declarations(kernel), "apps/notes/src/x.ts": "" });
    expect(checkAppsDeclared(tree).findings).toEqual([]);
    expect(checkAppDeclarations(tree).findings).toEqual([expect.objectContaining({ app: "notes", rules: ["ARCH-26"], message: expect.stringMatching(/apps\/notes\/app\.json: missing/) as unknown })]);
  });

  it("files a failure across the declarations under apps, not a glob", () => {
    expect(checkAppDeclarations(repositoryTree(declarations(notes))).findings.map((f) => f.app)).toEqual(["apps"]);
  });
});

describe("checkSharedFilesNameNoApp", () => {
  const apps = declarations(kernel, notes, ledgerBook);

  it.each([
    ["kebab", "infra/stack.ts", "deploy('ledger-book')"],
    ["snake", "scripts/deploy.sh", "ledger_book_url=1"],
    ["constant", "infra/env.ts", "LEDGER_BOOK_ORIGIN"],
    ["camel", "infra/env.ts", "const ledgerBookStack = 1"],
    ["Pascal", "infra/env.ts", "new LedgerBookStack()"],
    ["a word", "eslint.config.js", "files: ['apps/notes/**']"],
    ["a dot directory", ".github/workflows/deploy.yml", "run: deploy notes"],
  ])("refuses an app named in %s form", (_, path, text) => {
    const findings = checkSharedFilesNameNoApp(repositoryTree({ ...apps, [path]: text })).findings;
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toMatch(new RegExp(`^${path.replaceAll(".", "\\.")} names the app .* \\(line 1\\)`));
  });

  it("leaves words that only contain an app's name, the kernel's name and the exempt paths alone", () => {
    const tree = repositoryTree({
      ...apps,
      "infra/a.ts": "keynotes ledger booking import '@yourfriendaaron/kernel'; apps/kernel",
      "docs/notes.md": "notes",
      "doctrine-local/departures.md": "notes",
      ".beads/issues.jsonl": "notes",
      ".actionspace/contract-index.md": "notes",
      "pnpm-lock.yaml": "apps/notes:",
      "packages/x/node_modules/y/notes.js": "notes",
      "apps/ledger-book/src/x.ts": "notes",
    });
    expect(checkSharedFilesNameNoApp(tree).findings).toEqual([]);
  });

  it("reads the kernel's directory as shared, its own name and its build output aside", () => {
    const tree = repositoryTree({
      ...apps,
      "apps/kernel/src/environments.ts": "const kernel = 1;\nexport const APPS = [{ name: 'notes' }, { name: 'ledger-book' }];",
      "apps/kernel/dist/environments.js": "notes",
      "apps/kernel/node_modules/x/index.js": "notes",
      "apps/kernel/app.json": JSON.stringify(kernel),
    });
    expect(checkSharedFilesNameNoApp(tree).findings.map((f) => [f.app, f.message.split(" names")[0]]).sort()).toEqual([
      ["ledger-book", "apps/kernel/src/environments.ts"],
      ["notes", "apps/kernel/src/environments.ts"],
    ]);
  });

  it("allows a path given with a reason, and refuses an allowance with none", () => {
    const tree = repositoryTree({ ...apps, "README.md": "notes", "infra/legacy/a.ts": "notes", "infra/b.ts": "notes" });
    const { findings } = checkSharedFilesNameNoApp(tree, {
      allowed: [
        { path: "README.md", reason: "the product page names each app for its readers" },
        { path: "infra/legacy/", reason: "the retired stack, deleted with its last deploy" },
        { path: "infra/b.ts", reason: " " },
      ],
    });
    expect(findings.map((f) => f.message)).toEqual([expect.stringMatching(/infra\/b\.ts with no reason/), expect.stringMatching(/^infra\/b\.ts names the app "notes"/)]);
  });

  it("reads nothing while no app is declared", () => {
    expect(checkSharedFilesNameNoApp(repositoryTree({ "apps/notes/src/x.ts": "", "infra/a.ts": "notes" })).findings).toEqual([]);
  });

  it("runs in checkRepository over the shared files readRepository reads, the missing-declaration warning as a warning", async () => {
    const root = onDisk({
      ...apps,
      "infra/stack.ts": "const notesOrigin = 1;",
      "node_modules/x/notes.js": "notes",
      "apps/kernel/src/apps.ts": "export const NOTES = 1;",
      "apps/kernel/dist/apps.js": "notes",
      "apps/kernel/docs/apps.md": "notes",
    });
    const tree = readRepository(root);
    expect([...(tree.shared ?? new Map()).keys()].sort()).toEqual(["apps/kernel/app.json", "apps/kernel/src/apps.ts", "infra/stack.ts"]);
    const verdict = await checkRepository(tree, { today: "2026-11-13" });
    expect(verdict.findings.filter((f) => f.check === "checkSharedFilesNameNoApp").map((f) => f.app)).toEqual(["notes", "notes"]);

    const bare = onDisk({ "apps/kernel/src/x.ts": "", "infra/stack.ts": "notes" });
    expect(readRepository(bare).shared).toBeUndefined();
    const warned = await checkRepository(readRepository(bare), {
      today: "2026-11-13",
      warnFirst: { installed: "1.0.0", exempt: [{ id: "checkAppsDeclared", error: "2.0.0" }] },
    });
    expect(warned.warnings.map((f) => [f.check, f.app])).toEqual([["checkAppsDeclared", "kernel"]]);
    expect(warned.findings.filter((f) => f.check.startsWith("checkApp"))).toEqual([]);
  });

  it("finds the kernel by parsing its declaration, so an escaped kind still scans its directory", () => {
    const escaped = '{"name":"kernel","kind":"\\u006bernel","label":"Kernel","local":{"port":3001},"production":{"origin":"https://kernel.acme.example","deploy":true},"database":"kernel"}';
    const root = onDisk({ ...declarations(notes), "apps/kernel/app.json": escaped, "apps/kernel/src/apps.ts": "export const NOTES = 1;" });
    expect([...(readRepository(root).shared ?? new Map()).keys()]).toContain("apps/kernel/src/apps.ts");
  });

  it("reads git's view in a work tree, ignored build output left out", () => {
    const root = onDisk({ ...apps, ".gitignore": "build/\n", "infra/stack.ts": "notes", "build/out.js": "notes" });
    execFileSync("git", ["init", "-q"], { cwd: root });
    const shared = [...readSharedFiles(root).keys()];
    expect(shared).toContain("infra/stack.ts");
    expect(shared).not.toContain("build/out.js");
  });

  it("walks the file system only outside a git work tree", () => {
    const root = onDisk({ "infra/stack.ts": "notes", "build/out.js": "notes" });
    expect([...readSharedFiles(root).keys()].sort()).toEqual(["build/out.js", "infra/stack.ts"]);
  });

  it("throws when git fails inside a work tree, never falling back to the file walk", () => {
    // A worktree's .git file pointing at a git directory that is gone.
    const root = onDisk({ ".git": "gitdir: /nonexistent/worktrees/gone\n", "infra/stack.ts": "notes", "build/out.js": "notes" });
    expect(() => readSharedFiles(root)).toThrow();
  });
});
