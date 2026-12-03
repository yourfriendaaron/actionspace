/**
 * `checkRepository` runs every check over every app of a tree. Most cases
 * build the tree in memory with `repositoryTree`; `fixtures/repository/clean`
 * holds two apps that pass and, in `failing`, the first app passes, the second
 * breaks four rules and the third commits no snapshot. Those two, this
 * repository and one scratch tree are read through `readRepository`, the
 * filesystem adapter.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CHECKS } from "../src/checks.js";
import { cite } from "../src/cite.js";
import * as pack from "../src/index.js";
import { AuditEnvelopeSchema, HAND_MOUNT_RULE, VISIBILITY_RULE, checkRepository, readRepository, repositoryTree } from "../src/index.js";
import type { RepositoryOptions } from "../src/index.js";
import { NO_PRODUCTION_DATABASE, RESTORE_MAX_AGE_DAYS } from "../src/repository.js";
import * as coverage from "../src/fault-injection-coverage.js";
import * as localOnly from "../src/local-only-scripts.js";
import * as projection from "../src/search-projection.js";
import * as reach from "../src/source-reach.js";
import { expectCites } from "./corpus.js";

/** Every file the TypeScript parser is handed, so a test can count the parses of one run. */
const parsed = vi.hoisted(() => [] as string[]);
vi.mock("typescript", async (original) => {
  const actual = (await original()) as { default: Record<string, unknown> };
  const counted = Object.create(actual.default) as Record<string, unknown>;
  const parse = actual.default["createSourceFile"] as (file: string, ...rest: unknown[]) => unknown;
  Object.defineProperty(counted, "createSourceFile", {
    value: (file: string, ...rest: unknown[]) => {
      parsed.push(file);
      return parse(file, ...rest);
    },
  });
  return { ...actual, default: counted };
});

const TODAY = "2026-10-11";
const tree = (name: string): string => fileURLToPath(new URL(`./fixtures/repository/${name}/`, import.meta.url));
/** Where an in-memory tree says it sits, for the lint config's paths and the report. */
const ROOT = "/repository";

const WORKSPACE = 'packages:\n  - "apps/*"\n  - "packages/*"\n';
const ADDENDUM = [
  "# Security addendum",
  "## Data classification",
  "Work email addresses.",
  "## Deletion procedure",
  "Soft delete, then removal when the audit window closes.",
  "## Restore test",
  "Recovery point objective: 24 hours. Recovery time objective: 2 hours.",
  "2026-09-01: restored into staging and queried.",
  "",
].join("\n\n");

/** A tree being written in memory: its files by repository path, and its empty directories. */
interface Draft {
  files: Record<string, string>;
  directories: string[];
}
const write = (draft: Draft, path: string, text: string): void => {
  draft.files[path] = text;
};
const mkdir = (draft: Draft, path: string): void => {
  draft.directories.push(path);
};
const remove = (draft: Draft, path: string): void => {
  delete draft.files[path];
};

/** A tree of the right shape: the workspace file, and an addendum in each `apps/<app>` named. */
function emptyTree(...dirs: string[]): Draft {
  const root: Draft = { files: {}, directories: [] };
  write(root, "pnpm-workspace.yaml", WORKSPACE);
  for (const dir of dirs) {
    mkdir(root, dir);
    const app = /^apps\/[^/]+/.exec(dir)?.[0];
    if (app !== undefined) write(root, `${app}/SECURITY.md`, ADDENDUM);
  }
  return root;
}

/**
 * `checkRepository` over a draft built in memory, or over a directory read
 * from disk. These trees declare no app, which an adopter sees as the
 * `checkAppsDeclared` warning (`ARCH-26`), so the checks here run as theirs do.
 */
const UNDECLARED: NonNullable<RepositoryOptions["warnFirst"]> = { installed: "1.0.0", exempt: [{ id: "checkAppsDeclared", error: "2.0.0" }] };
const check = (options: RepositoryOptions & { root: Draft | string }) => {
  const { root, ...rest } = options;
  const read = typeof root === "string" ? readRepository(root, rest) : repositoryTree(root.files, { root: ROOT, directories: root.directories });
  return checkRepository(read, { warnFirst: UNDECLARED, ...rest });
};

/** A role split over unqualified tables: an owner, a runtime role and a read-only role. */
const ROLE_SPLIT = (...tables: string[]): string =>
  [
    "CREATE ROLE app_owner NOLOGIN;",
    ...tables.map((table) => `ALTER TABLE ${table} OWNER TO app_owner;`),
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${tables.join(", ")} TO app_runtime;`,
    `GRANT SELECT ON TABLE ${tables.join(", ")} TO app_reader;`,
    "",
  ].join("\n");

describe("the checks register", () => {
  it("names only active rules", () => {
    for (const check of CHECKS) {
      expect(check.enforces.length, check.name).toBeGreaterThan(0);
      for (const id of check.enforces) expect(() => cite(id), `${check.name}: ${id}`).not.toThrow();
    }
  });

  it("names only functions the pack exports and tools of the repository, once each", () => {
    const exported = { ...pack, ...reach, ...projection, ...localOnly, ...coverage } as Record<string, unknown>;
    for (const check of CHECKS) expect(typeof exported[check.name], check.name).toBe(check.tool === undefined ? "function" : "undefined");
    expect(new Set(CHECKS.map((check) => check.name)).size).toBe(CHECKS.length);
  });

  it("holds every check function the pack exports", () => {
    // A deprecated alias runs the registered check it names.
    const aliases: Readonly<Record<string, string>> = { checkOneDispatchPath: "checkDispatchReach", checkContactDispatchPath: "checkDispatchReach" };
    const names = [...Object.keys(pack), ...Object.keys(reach), ...Object.keys(projection), ...Object.keys(localOnly), ...Object.keys(coverage)].filter((name) => /^check[A-Z]/.test(name));
    expect(names.filter((name) => !CHECKS.some((check) => check.name === (aliases[name] ?? name)))).toEqual([]);
  });
});


describe("readRepository", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repository-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const put = (path: string, text = ""): void => {
    mkdirSync(join(scratch, path, ".."), { recursive: true });
    writeFileSync(join(scratch, path), text);
  };

  it("reads what the checks read, once: apps, package migrations, named script directories and guardedIn modules", () => {
    for (const path of [
      "pnpm-workspace.yaml",
      "doctrine-local/departures.md",
      "README.md",
      "apps/desk/SECURITY.md",
      "apps/desk/src/server.ts",
      "apps/desk/src/.generated/routes.ts",
      "apps/desk/src/dist/bundle.ts",
      "apps/desk/src/node_modules/lib/index.ts",
      "apps/desk/scripts/.local/seed.mjs",
      "apps/desk/.next/cache.js",
      "apps/desk/dist/server.js",
      "apps/desk/node_modules/pg/index.js",
      "apps/.template/README.md",
      "packages/store/migrations/0000_init.sql",
      "packages/store/src/index.ts",
      "tools/seed/run.sh",
      "tools/guard.ts",
      "tools/other.ts",
    ]) {
      put(path, path);
    }
    mkdirSync(join(scratch, "apps/desk/migrations"), { recursive: true });

    const read = readRepository(scratch, { scripts: { directories: ["tools/seed/"], guardedIn: [{ module: "tools/guard.ts" }] } });
    expect(read.root).toBe(scratch);
    expect([...read.files.keys()].sort()).toEqual([
      "apps/desk/SECURITY.md",
      "apps/desk/scripts/.local/seed.mjs",
      "apps/desk/src/.generated/routes.ts",
      "apps/desk/src/dist/bundle.ts",
      "apps/desk/src/server.ts",
      "doctrine-local/departures.md",
      "packages/store/migrations/0000_init.sql",
      "pnpm-workspace.yaml",
      "tools/guard.ts",
      "tools/seed/run.sh",
    ]);
    expect(read.files.get("apps/desk/src/server.ts")).toBe("apps/desk/src/server.ts");
    for (const directory of ["apps", "apps/desk", "apps/desk/migrations", "apps/desk/src", "packages/store/migrations", "tools/seed"]) {
      expect(read.directories.has(directory), directory).toBe(true);
    }
    for (const directory of ["apps/.template", "apps/desk/dist", "apps/desk/.next", "apps/desk/node_modules", "packages/store/src"]) {
      expect(read.directories.has(directory), directory).toBe(false);
    }
  });
});

describe("checkRepository", () => {
  it("passes a tree of two clean apps and says which it read", async () => {
    const verdict = await check({ root: tree("clean"), today: TODAY });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.apps).toEqual(["desk", "ledger"]);
    expect(verdict.report.split("\n")[0]).toBe("apps checked: desk, ledger");
    expect(verdict.warnings.map((f) => f.check)).toEqual(["checkAppsDeclared", "checkAppsDeclared"]);
  });

  it("reaches every app: the second breaks four rules, the third commits no snapshot", async () => {
    const verdict = await check({ root: tree("failing"), today: TODAY });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => [f.app, f.check, f.rules.join(" ")]).sort()).toEqual([
      ["ledger", "checkAttestations", "CAP-17"],
      ["ledger", "checkMigrations", "DATA-09"],
      ["ledger", "checkSourceReach", "CAP-08"],
      ["ledger", "checkSurfaceRecord", "CAP-15 MCP-15"],
      ["portal", "checkRepository", "CAP-14"],
      ["portal", "checkRepository", "CAP-14"],
    ]);
    for (const id of ["CAP-14", "CAP-17", "CAP-15", "DATA-09", "CAP-08"]) {
      expect(verdict.report).toContain(`${id} (`);
    }
    expect(verdict.report).toContain("ledger · checkSourceReach · CAP-08: sync_entries");
    for (const finding of verdict.findings) expectCites(finding.message, finding.check);
  });

  it("holds an opt-out to the date it is handed", async () => {
    const verdict = await check({ root: tree("clean"), today: "2027-06-01" });
    expect(verdict.findings.map((f) => [f.app, f.rules])).toEqual([["desk", ["CAP-17"]]]);
  });

  it("hands each app its own source-reach options", async () => {
    const verdict = await check({
      root: tree("failing"),
      today: TODAY,
      apps: { ledger: { reach: { notOwed: [{ capability: "sync_entries", fact: "external", reason: "the fixture's bank is in-process" }] } } },
    });
    expect(verdict.findings.map((f) => f.check)).not.toContain("checkSourceReach");
  });

  it("holds every script an app carries to the local-only guard or its notOwed entry (SEC-20)", async () => {
    const root = emptyTree("apps/desk/scripts/local");
    write(root, "apps/desk/capability-snapshot.json", "[]");
    write(root, "apps/desk/surface-matrix.json", "[]");
    write(root, "apps/desk/scripts/local/seed.mjs", "await pool.query(`INSERT INTO grants (sub) VALUES ($1)`, [sub]);\n");
    write(root, "apps/desk/scripts/write-snapshot.mjs", "writeFileSync(target, JSON.stringify(rows));\n");
    write(root, "apps/desk/scripts/tables.d.mts", "export declare const TABLES: readonly string[];\n");

    const verdict = await check({ root, today: TODAY });
    expect(verdict.findings.map((f) => [f.app, f.check, f.rules.join(" ")])).toEqual([
      ["desk", "checkLocalOnlyScripts", "SEC-20"],
      ["desk", "checkLocalOnlyScripts", "SEC-20"],
    ]);
    expect(verdict.report).toContain("desk · checkLocalOnlyScripts · SEC-20: scripts/local/seed.mjs: reads as a script that can seed and neither makes");
    for (const finding of verdict.findings) expectCites(finding.message, finding.check);

    write(
      root,
      "apps/desk/scripts/local/seed.mjs",
      [
        'import { assertLocalOnly } from "@yourfriendaaron/dev-stack";',
        "assertLocalOnly({ manifest, databases: [url] });",
        "await pool.query(`INSERT INTO grants (sub) VALUES ($1)`, [sub]);",
      ].join("\n"),
    );
    const listed = await check({
      root,
      today: TODAY,
      apps: { desk: { scripts: { notOwed: [{ script: "scripts/write-snapshot.mjs", reason: "writes the registry snapshot file; opens no database" }] } } },
    });
    expect(listed.ok, listed.report).toBe(true);

    // Catches: an entry left listed after the app's scripts/ is deleted, never reported because the check read no folder.
    for (const path of Object.keys(root.files)) if (path.startsWith("apps/desk/scripts/")) remove(root, path);
    root.directories = root.directories.filter((dir) => !dir.startsWith("apps/desk/scripts"));
    const orphaned = await check({
      root,
      today: TODAY,
      apps: { desk: { scripts: { notOwed: [{ script: "scripts/write-snapshot.mjs", reason: "writes the registry snapshot file; opens no database" }] } } },
    });
    expect(orphaned.findings.map((f) => [f.app, f.check])).toEqual([["desk", "checkLocalOnlyScripts"]]);
    expect(orphaned.report).toContain("scripts/write-snapshot.mjs: is listed and is not a script read; remove the entry");
    const none = await check({ root, today: TODAY });
    expect(none.ok, none.report).toBe(true);
  });

  it("reads a guardedIn module from anywhere in the app (SEC-20)", async () => {
    const root = emptyTree("apps/desk/scripts", "apps/desk/src/local");
    write(root, "apps/desk/capability-snapshot.json", "[]");
    write(root, "apps/desk/surface-matrix.json", "[]");
    write(root, "apps/desk/scripts/seed.mjs", 'import "../src/local/guard.js";\nawait pool.query(`INSERT INTO grants (sub) VALUES ($1)`, [sub]);\n');
    const guardedIn = [{ script: "scripts/seed.mjs", module: "src/local/guard.ts" }];
    const absent = await check({ root, today: TODAY, apps: { desk: { scripts: { guardedIn } } } });
    expect(absent.findings.map((f) => f.check)).toEqual(["checkLocalOnlyScripts"]);

    write(
      root,
      "apps/desk/src/local/guard.ts",
      'import { assertLocalOnly } from "@yourfriendaaron/dev-stack";\nassertLocalOnly({ manifest, databases: [url] });\n',
    );
    const verdict = await check({ root, today: TODAY, apps: { desk: { scripts: { guardedIn } } } });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  describe("the scripts option's directories (SEC-20)", () => {
    const SEED = "await pool.query(`INSERT INTO grants (sub) VALUES ($1)`, [sub]);\n";
    const GUARDED = ['import { assertLocalOnly } from "@yourfriendaaron/dev-stack";', "assertLocalOnly({ manifest, databases: [url] });", SEED].join("\n");
    const seeded = (): Draft => {
      const root = emptyTree("scripts", "tools/seed");
      write(root, "scripts/seed.mjs", SEED);
      return root;
    };

    it("reads no root scripts/ unless it is named", async () => {
      const verdict = await check({ root: seeded(), today: TODAY });
      expect(verdict.ok, verdict.report).toBe(true);
      const empty = await check({ root: seeded(), today: TODAY, scripts: { directories: [] } });
      expect(empty.ok, empty.report).toBe(true);
    });

    it("accepts a fixture entry for a named directory", async () => {
      const root = seeded();
      const fixture = [{ script: "scripts/seed.mjs", reason: "seeds a database it created and binds loopback only" }];
      const listed = await check({ root, today: TODAY, scripts: { directories: ["scripts"], fixture } });
      expect(listed.ok, listed.report).toBe(true);
      const blank = await check({ root, today: TODAY, scripts: { directories: ["scripts"], fixture: [{ ...fixture[0]!, reason: "" }] } });
      expect(blank.report).toContain("its fixture entry carries no reason");
    });

    it("accepts a fixtureDirs entry for a named directory, and refuses one with no reason", async () => {
      const root = seeded();
      const fixtureDirs = [{ dir: "scripts", reason: "each seeds a database it created and binds loopback only" }];
      const listed = await check({ root, today: TODAY, scripts: { directories: ["scripts"], fixtureDirs } });
      expect(listed.ok, listed.report).toBe(true);
      const blank = await check({ root, today: TODAY, scripts: { directories: ["scripts"], fixtureDirs: [{ ...fixtureDirs[0]!, reason: "" }] } });
      expect(blank.report).toContain("its fixtureDirs entry carries no reason");
    });

    it("holds a named directory to the guard, a notOwed entry or a guardedIn entry", async () => {
      const root = seeded();
      const reported = await check({ root, today: TODAY, scripts: { directories: ["scripts"] } });
      expect(reported.findings.map((f) => [f.app, f.check, f.rules.join(" ")])).toEqual([["scripts", "checkLocalOnlyScripts", "SEC-20"]]);
      expect(reported.report).toContain("scripts/seed.mjs: reads as a script that can seed and neither makes");
      for (const finding of reported.findings) expectCites(finding.message, finding.check);

      const listed = await check({
        root,
        today: TODAY,
        scripts: { directories: ["./scripts/"], notOwed: [{ script: "scripts/seed.mjs", reason: "the query text is a fixture string", ignores: ["seed"] }] },
      });
      expect(listed.ok, listed.report).toBe(true);

      const noReason = await check({ root, today: TODAY, scripts: { directories: ["scripts"], notOwed: [{ script: "scripts/seed.mjs", reason: "", ignores: ["seed"] }] } });
      expect(noReason.findings.map((f) => f.message).join("\n")).toContain("carries no reason");

      write(root, "scripts/seed.mjs", GUARDED);
      const guarded = await check({ root, today: TODAY, scripts: { directories: ["scripts"] } });
      expect(guarded.ok, guarded.report).toBe(true);
    });

    it("accepts a notOwed entry with a reason and a guardedIn module from the repository", async () => {
      const root = seeded();
      write(root, "scripts/tables.mjs", "writeFileSync(target, JSON.stringify(rows));\n");
      write(root, "scripts/seed.mjs", 'import "../tools/guard.js";\n' + SEED);
      mkdir(root, "tools");
      const scripts = {
        directories: ["scripts"],
        notOwed: [{ script: "scripts/tables.mjs", reason: "writes a file; opens no database" }],
        guardedIn: [{ script: "scripts/seed.mjs", module: "tools/guard.ts" }],
      };
      const absent = await check({ root, today: TODAY, scripts });
      expect(absent.findings).toHaveLength(1);
      write(root, "tools/guard.ts", 'import { assertLocalOnly } from "@yourfriendaaron/dev-stack";\nassertLocalOnly({ manifest, databases: [url] });\n');
      const verdict = await check({ root, today: TODAY, scripts });
      expect(verdict.ok, verdict.report).toBe(true);
    });

    it("reports a directory that is absent, under an app's scripts, absolute or outside the repository", async () => {
      const root = emptyTree("apps/desk/scripts", "scripts");
      write(root, "apps/desk/capability-snapshot.json", "[]");
      write(root, "apps/desk/surface-matrix.json", "[]");
      const verdict = await check({
        root,
        today: TODAY,
        scripts: { directories: ["missing", "apps/desk/scripts", "apps/desk/scripts/local", "/etc", "../elsewhere", "scripts/../../up", "."] },
      });
      expect(verdict.findings.map((f) => f.rules.join(" "))).toEqual(Array(7).fill("SEC-20"));
      const report = verdict.findings.map((f) => f.message).join("\n");
      expect(report).toContain("missing, which is not a directory");
      expect(report).toContain("apps/desk/scripts, which is under an app's scripts/");
      expect(report).toContain("/etc, which is not a path inside the repository");
      expect(report).toContain("../elsewhere, which is not a path inside the repository");
      expect(report).toContain("scripts/../../up, which is not a path inside the repository");
      expect(report).toContain("names the repository root");
      for (const finding of verdict.findings) expectCites(finding.message, finding.check);
    });

    it("reports an entry that names no script as stale", async () => {
      const root = seeded();
      write(root, "scripts/seed.mjs", GUARDED);
      const verdict = await check({
        root,
        today: TODAY,
        scripts: { directories: ["scripts"], notOwed: [{ script: "scripts/gone.mjs", reason: "was a one-off" }] },
      });
      expect(verdict.findings.map((f) => f.message).join("\n")).toContain("scripts/gone.mjs: is listed and is not a script read");
      const unnamed = await check({ root, today: TODAY, scripts: { directories: [], guardedIn: [{ script: "scripts/seed.mjs", module: "scripts/seed.mjs" }] } });
      expect(unnamed.ok).toBe(false);
    });
  });

  it("reads the visibility-declared option from the lint config it is handed (CAP-19)", async () => {
    const root = emptyTree("apps/desk");
    const snapshot = JSON.stringify([
      { name: "get_room", title: "Get a room", resource_type: "desk.room", surfaces: [], side_effects: ["read"], visibility: { resource: "deal_room", relation: ["member"] } },
    ]);
    write(root, "apps/desk/capability-snapshot.json", snapshot);
    write(root, "apps/desk/surface-matrix.json", "[]");
    mkdir(root, "apps/desk/migrations");
    write(
      root,
      "apps/desk/migrations/0000_init.sql",
      "CREATE SCHEMA desk;\nCREATE TABLE deal_rooms (id text PRIMARY KEY);\nALTER TABLE deal_rooms ENABLE ROW LEVEL SECURITY;\nCREATE POLICY member ON deal_rooms USING (id = current_setting('app.sub', true));\n",
    );
    write(root, "apps/desk/migrations/role-split.sql", ROLE_SPLIT("deal_rooms"));
    const files: string[] = [];
    const config = (resources: string[]) => (file: string) => {
      files.push(file);
      return Promise.resolve({ rules: { [VISIBILITY_RULE]: ["error", { resources }] } });
    };

    const unregistered = await check({ root, today: TODAY });
    expect(unregistered.findings.map((f) => [f.check, f.rules])).toEqual([["checkVisibilityOption", ["CAP-19"]]]);
    expect((await check({ root, today: TODAY, lintConfig: config([]) })).ok).toBe(false);
    const registered = await check({ root, today: TODAY, lintConfig: config(["deal_room"]) });
    expect(registered.ok, registered.report).toBe(true);
    expect(files.at(-1)).toBe(join(ROOT, "apps/desk/src/capabilities/index.ts"));
  });

  it("holds each app's mandate-writing capabilities to agent_reachable: false (IDN-15) and its agent definitions to a fault-injection test (WF-26)", async () => {
    const root = emptyTree("apps/desk");
    write(root, "apps/desk/capability-snapshot.json", JSON.stringify([{ name: "desk_draft_mandate", resource_type: "kernel.mandate", side_effects: ["write"], surfaces: ["rest"] }]));
    write(root, "apps/desk/surface-matrix.json", "[]");
    write(
      root,
      "apps/desk/src/agents/reproducer.ts",
      'import type { AgentDefinition } from "@yourfriendaaron/capability";\nexport const REPRODUCER: AgentDefinition = { authority_modes: ["on_request"] } as AgentDefinition;\n',
    );
    const found = async () =>
      (await check({ root, today: TODAY })).findings.filter((f) => f.check === "checkNotAgentReachable" || f.check === "checkFaultInjectionCoverage").map((f) => [f.app, f.check, f.rules.join(" ")]);
    expect(await found()).toEqual([
      ["desk", "checkNotAgentReachable", "IDN-15"],
      ["desk", "checkFaultInjectionCoverage", "WF-26"],
    ]);
    write(root, "apps/desk/capability-snapshot.json", JSON.stringify([{ name: "desk_draft_mandate", resource_type: "kernel.mandate", side_effects: ["write"], surfaces: ["rest"], agent_reachable: false }]));
    write(
      root,
      "apps/desk/test/reproducer.test.ts",
      'import { runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";\nit("drives", async () => { await runFaultInjection({ definitions: [], modes: ["on_request"] }); });\n',
    );
    expect(await found()).toEqual([]);
  });

  it("holds each app's money capabilities to their declaration and its payees to a person (CAP-34, CAP-34a, CAP-34e, SEC-34)", async () => {
    const root = emptyTree("apps/desk");
    write(root, "apps/desk/surface-matrix.json", "[]");
    write(
      root,
      "apps/desk/capability-snapshot.json",
      JSON.stringify([
        { name: "pay_supplier", resource_type: "desk.purchase", side_effects: ["write", "external"], surfaces: ["rest"], money_movement: { direction: "out" } },
        { name: "record_payee", resource_type: "desk.payee", side_effects: ["write"], surfaces: ["rest"] },
      ]),
    );
    const findings = (await check({ root, today: TODAY })).findings.filter((f) => f.check === "checkMoneyMovement");
    expect(new Set(findings.flatMap((f) => f.rules))).toEqual(new Set(["CAP-34", "CAP-34a", "CAP-34e", "SEC-34"]));
    expect(findings.find((f) => f.rules.includes("SEC-34"))?.message).toContain("record_payee writes a payee");
  });

  it("holds each agent definition's read set to the resource types of its app, from the snapshot or the definitions handed in (CAP-30e)", async () => {
    const root = emptyTree("apps/desk");
    write(root, "apps/desk/surface-matrix.json", "[]");
    const agents = [{ name: "researcher", read_set: { resource_types: ["desk.firm", "desk.ledger"] } }];
    write(root, "apps/desk/capability-snapshot.json", JSON.stringify([{ name: "read_firm", resource_type: "desk.firm", side_effects: [], surfaces: ["rest"], agent_definitions: agents }]));
    const found = async (options: RepositoryOptions = {}) =>
      (await check({ root, today: TODAY, ...options })).findings.filter((f) => f.check === "checkAgentReadSet").map((f) => [f.rules, f.message.includes("desk.ledger"), f.message.includes("secret")]);
    expect(await found()).toEqual([[["CAP-30e"], true, false]]);
    const definition = { name: "researcher", app: "desk", offered_capabilities: [], read_set: { resource_types: ["desk.firm"], data_classes: ["internal", "secret"] } };
    expect(await found({ apps: { desk: { agentDefinitions: [definition] } } })).toEqual([[["CAP-30e"], false, true]]);
  });

  it("holds a contact message kind an agent reaches to its disclosure label, and consent to a person (CNT-02, CNT-10, CNT-04)", async () => {
    const root = emptyTree("apps/desk");
    write(root, "apps/desk/surface-matrix.json", "[]");
    const agents = [{ name: "concierge", read_set: { resource_types: ["desk.visit"] } }];
    write(
      root,
      "apps/desk/capability-snapshot.json",
      JSON.stringify([
        { name: "book_visit", resource_type: "desk.visit", side_effects: ["write", "external"], surfaces: ["rest"], contact_kinds: ["desk.visit_booked"], agent_definitions: agents },
        { name: "note_visit", resource_type: "desk.visit", side_effects: ["write"], surfaces: ["rest"], contact_kinds: ["desk.visit_noted"] },
        { name: "record_consent", resource_type: "contacts.consent", side_effects: ["write"], surfaces: ["rest"] },
      ]),
    );
    const contacts = new Set(["checkContactKindsListed", "checkDisclosureLabel", "checkConsentNotAgentReachable"]);
    const found = async (options: RepositoryOptions = {}) =>
      (await check({ root, today: TODAY, ...options })).findings.filter((f) => contacts.has(f.check)).map((f) => [f.check, f.rules.join(" ")]);
    // No definitions handed in: neither the label nor the consent offer can be read; the snapshot alone shows record_consent reachable.
    expect(await found()).toEqual([
      ["checkContactKindsListed", "CNT-02"],
      ["checkDisclosureLabel", "CNT-10"],
      ["checkConsentNotAgentReachable", "CNT-04"],
      ["checkConsentNotAgentReachable", "CNT-04"],
    ]);
    const concierge = { name: "concierge", app: "desk", offered_capabilities: ["desk.book_visit", "desk.record_consent"], read_set: { resource_types: ["desk.visit"], data_classes: ["internal"] } };
    const kinds = [
      { name: "desk.visit_booked", renderers: { en: () => "", pl: () => "" }, disclosure_labels: { en: "Sent by an assistant" } },
      { name: "desk.visit_noted", renderers: { en: () => "" } },
    ];
    const handed = await check({ root, today: TODAY, apps: { desk: { agentDefinitions: [concierge], contactKinds: kinds } } });
    expect(handed.findings.filter((f) => contacts.has(f.check)).map((f) => [f.check, f.rules.join(" ")])).toEqual([
      ["checkContactKindsListed", "CNT-02"],
      ["checkDisclosureLabel", "CNT-10"],
      ["checkConsentNotAgentReachable", "CNT-04"],
      ["checkConsentNotAgentReachable", "CNT-04"],
    ]);
    const report = handed.report;
    expect(report).toContain("note_visit lists contact message kinds and does not declare external");
    expect(report).toContain("declares no disclosure label for pl");
    expect(report).toContain("offers desk.record_consent");
  });

  it("holds each app's Non-capability paths table and the lint entry of every surface file (SEC-01a)", async () => {
    const root = emptyTree("apps/desk/src/surfaces/hooks");
    write(root, "apps/desk/capability-snapshot.json", "[]");
    write(root, "apps/desk/surface-matrix.json", "[]");
    for (const file of ["rest.ts", "hooks/billing.ts", "types.d.ts", "notes.md"]) write(root, `apps/desk/src/surfaces/${file}`, "");
    const readme = (reason: string): void =>
      write(root, "apps/desk/README.md", `# desk\n\n## Non-capability paths\n\n| Path | Auth | Purpose |\n| --- | --- | --- |\n| \`/mcp\` | kernel JWT | ${reason} |\n`);
    const asked: string[] = [];
    const config = (path: string, unread = "") => (file: string) => {
      asked.push(file);
      const on = file.includes("/src/surfaces/") && !file.endsWith(unread || "\0");
      return Promise.resolve({ rules: on ? { [HAND_MOUNT_RULE]: ["error", { allow: [{ path, reason: "Transport." }] }] } : {} });
    };
    const found = async (lintConfig?: ReturnType<typeof config>) =>
      (await check({ root, today: TODAY, ...(lintConfig === undefined ? {} : { lintConfig }) })).findings.map((f) => [f.app, f.check, f.rules, f.message]);

    readme("Transport for the agent surface.");
    expect(await found(config("/mcp"))).toEqual([]);
    // Each source file is asked for by its own path; a declaration file and a note are not source.
    expect(asked.filter((file) => file.includes("/src/surfaces/")).map((file) => file.slice(ROOT.length + 1))).toEqual([
      "apps/desk/src/surfaces/hooks/billing.ts",
      "apps/desk/src/surfaces/rest.ts",
    ]);
    expect((await found(config("/debug"))).map((f) => f.slice(0, 3))).toEqual([["desk", "checkUnauthenticatedRoutes", ["SEC-01a"]]]);
    // One file the config leaves the rule off for, and a run handed no lint config at all.
    const one = await found(config("/mcp", "billing.ts"));
    expect(one.map((f) => f[1])).toEqual(["checkUnauthenticatedRoutes"]);
    expect(one[0]?.[3]).toContain("does not read apps/desk/src/surfaces/hooks/billing.ts at error");
    const none = await found();
    expect(none.map((f) => f[1])).toEqual(["checkUnauthenticatedRoutes"]);
    expect(none[0]?.[3]).toContain("apps/desk/src/surfaces/hooks/billing.ts, apps/desk/src/surfaces/rest.ts");
    readme("");
    expect((await found(config("/mcp"))).map((f) => [f[1], f[2]])).toEqual([["checkUnauthenticatedRoutes", ["SEC-01a"]]]);
  });

  describe("the role split and row-level security (DATA-05a, DATA-01a, AUD-02a, DATA-21a)", () => {
    const DIR = "src/db/migrations";
    const app = (name: string, files: Record<string, string>, snapshot?: unknown[]): Draft => {
      const root = emptyTree(`apps/${name}/${DIR}`);
      for (const [file, text] of Object.entries(files)) write(root, `apps/${name}/${DIR}/${file}`, text);
      if (snapshot !== undefined) {
        write(root, `apps/${name}/capability-snapshot.json`, JSON.stringify(snapshot));
        write(root, `apps/${name}/surface-matrix.json`, "[]");
      }
      return root;
    };
    const mine = (verdict: Awaited<ReturnType<typeof checkRepository>>) =>
      verdict.findings.filter((f) => /^check(RoleSplit|RowLevelSecurity)$/.test(f.check)).map((f) => [f.check, f.rules.join(" ")]);
    const ROW = { name: "get_item", title: "Get an item", surfaces: [], side_effects: ["read"], visibility: null, resource_type: "stock.item" };
    const STOCK = "CREATE SCHEMA stock;\nCREATE TABLE stock.items (id text PRIMARY KEY);\n";

    it("passes an app whose role split sits beside its migrations, in the runsheet's directory", async () => {
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": ROLE_SPLIT("stock.items") }, [ROW]);
      expect(mine(await check({ root, today: TODAY }))).toEqual([]);
    });

    it("refuses an app with migrations and no role split, naming the rule and the file", async () => {
      const root = app("stock", { "0000_init.sql": STOCK }, [ROW]);
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("apps/stock/src/db/migrations/role-split.sql: the file is not there");
    });

    it("refuses an app whose registry names a domain and that holds no migration, unless it has no production database", async () => {
      const root = app("stock", {}, [ROW]);
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-01a"], ["checkRoleSplit", "DATA-05a"]]);
      write(root, "apps/stock/SECURITY.md", ADDENDUM.replace(/Recovery point[^]*$/, `${NO_PRODUCTION_DATABASE}\n`));
      expect(mine(await check({ root, today: TODAY }))).toEqual([]);
    });

    it("refuses a role split no parse reads", async () => {
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": "-- to do\n" }, [ROW]);
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("apps/stock/src/db/migrations/role-split.sql: the file holds no GRANT");
    });

    it("fails a visibility-declared table with no policy, and a planted grant across schemas", async () => {
      const row = { ...ROW, visibility: { resource: "stock.item", relation: ["owner"], id: "id" } };
      const sql = `${STOCK}CREATE SCHEMA sales;\nCREATE TABLE sales.orders (id text PRIMARY KEY);\n`;
      const split = `${ROLE_SPLIT("stock.items")}GRANT SELECT ON sales.orders TO app_runtime;\n`;
      const root = app("stock", { "0000_init.sql": sql, "role-split.sql": split }, [row]);
      const lintConfig = () => Promise.resolve({ rules: { [VISIBILITY_RULE]: ["error", { resources: ["stock.item"] }] } });
      expect(mine(await check({ root, today: TODAY, lintConfig }))).toEqual([
        ["checkRoleSplit", "DATA-05a"],
        ["checkRowLevelSecurity", "DATA-21a"],
        ["checkRowLevelSecurity", "DATA-21a"],
      ]);
    });

    it("refuses a migration kept in a subdirectory, which the runner never applies, and lets none of it clear the end state", async () => {
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": `${ROLE_SPLIT("stock.items")}GRANT TRUNCATE ON stock.items TO app_runtime;\n` }, [ROW]);
      mkdir(root, `apps/stock/${DIR}/attic`);
      write(root, `apps/stock/${DIR}/attic/0001_fix.sql`, "REVOKE TRUNCATE ON stock.items FROM app_runtime;\n");
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("TRUNCATE");
      expect(verdict.findings.filter((f) => f.check === "checkMigrations").map((f) => f.message)).toEqual([
        expect.stringContaining(`apps/stock/${DIR}/attic/0001_fix.sql sits in a subdirectory of the migrations directory`),
      ]);
    });

    it("refuses the no-database sentence where SQL elsewhere in the app creates a table or grants, naming the file", async () => {
      const root = app("stock", {}, [ROW]);
      write(root, "apps/stock/SECURITY.md", ADDENDUM.replace(/Recovery point[^]*$/, `${NO_PRODUCTION_DATABASE}\n`));
      mkdir(root, "apps/stock/drizzle");
      write(root, "apps/stock/drizzle/report.sql", "-- CREATE TABLE in a comment\nSELECT count(*) FROM stock.items;\n");
      expect(mine(await check({ root, today: TODAY }))).toEqual([]);
      write(root, "apps/stock/drizzle/0000_init.sql", STOCK);
      write(root, "apps/stock/drizzle/role-split.sql", "GRANT ALL ON stock.items TO PUBLIC;\n");
      write(root, "apps/stock/drizzle/seed.sql", "CREATE TABLE IF NOT EXISTS stock.ticks (id text);\nCREATE TEMPORARY TABLE scratch (id text);\n");
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"], ["checkRoleSplit", "DATA-05a"], ["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("apps/stock/drizzle/0000_init.sql: the file creates a table or grants");
      expect(verdict.report).toContain("apps/stock/drizzle/role-split.sql: the file creates a table or grants");
      expect(verdict.report).toContain("apps/stock/drizzle/seed.sql: the file creates a table or grants");
    });

    it("refuses a snapshot row that names no domain where the app has SQL, naming the rule and the file", async () => {
      const rows = [ROW, { ...ROW, name: "get_other", resource_type: undefined }, { ...ROW, name: "get_flat", resource_type: "item" }];
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": ROLE_SPLIT("stock.items") }, rows);
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-01a"], ["checkRoleSplit", "DATA-01a"]]);
      expect(verdict.report).toContain('apps/stock/capability-snapshot.json: the capability "get_other"');
      expect(verdict.report).toContain('the capability "get_flat"');
    });

    it("refuses a second role split in the other migrations directory", async () => {
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": ROLE_SPLIT("stock.items") }, [ROW]);
      mkdir(root, "apps/stock/migrations");
      write(root, "apps/stock/migrations/role-split.sql", "GRANT ALL ON stock.items TO PUBLIC;\n");
      const verdict = await check({ root, today: TODAY });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("apps/stock/migrations/role-split.sql: a second role-split.sql is not read");
    });

    it("owes the kernel an audit table, found by its name or the auditTables option, and holds it append-only", async () => {
      const row = { ...ROW, resource_type: "trail.entry" };
      const sql = "CREATE SCHEMA trail;\nCREATE TABLE trail.entries (id text PRIMARY KEY);\n";
      const root = app("kernel", { "0000_init.sql": sql, "role-split.sql": ROLE_SPLIT("trail.entries") }, [row]);
      const options = { root, today: TODAY, auditValidator: (envelope: unknown) => AuditEnvelopeSchema.safeParse(envelope).success };
      const unnamed = await check(options);
      expect(mine(unnamed)).toEqual([["checkRoleSplit", "AUD-02a"]]);
      expect(unnamed.report).toContain("auditTables");
      const named = await check({ ...options, apps: { kernel: { roleSplit: { auditTables: ["trail.entries"] } } } });
      expect(mine(named)).toEqual([["checkRoleSplit", "AUD-02a"], ["checkRoleSplit", "AUD-02a"]]);
      expect(named.report).toContain("UPDATE");
      expect(named.report).toContain("reaches both INSERT and DELETE");
    });

    it("hands checkRoleSplit an app's relationshipTables and searchRuntimeRole, refused where the registry names no search domain", async () => {
      const root = app("stock", { "0000_init.sql": STOCK, "role-split.sql": ROLE_SPLIT("stock.items") }, [ROW]);
      const roleSplit = { relationshipTables: ["stock.items"], searchRuntimeRole: "stock_runtime" };
      const verdict = await check({ root, today: TODAY, apps: { stock: { roleSplit } } });
      expect(mine(verdict)).toEqual([["checkRoleSplit", "DATA-05a"], ["checkRoleSplit", "DATA-05a"]]);
      expect(verdict.report).toContain("the relationshipTables option names stock.items");
      expect(verdict.report).toContain("the searchRuntimeRole option names stock_runtime");
    });
  });

  it("parses each app's snapshot once for every check that reads it", async () => {
    const root = emptyTree("apps/desk");
    const snapshot = JSON.stringify([{ name: "read_firm", resource_type: "desk.firm", side_effects: [], surfaces: ["rest"], search: null }]);
    write(root, "apps/desk/capability-snapshot.json", snapshot);
    write(root, "apps/desk/surface-matrix.json", "[]");
    write(root, "apps/desk/src/capabilities/firm.ts", "export const firm = 1;\n");
    const parse = vi.spyOn(JSON, "parse");
    try {
      await check({ root, today: TODAY });
      expect(parse.mock.calls.filter(([text]) => text === snapshot).length).toBe(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("parses each source file of an app once for both source walks", async () => {
    const root = emptyTree("apps/crm/src/capabilities");
    write(root, "apps/crm/capability-snapshot.json", JSON.stringify([{ name: "rename_firm", surfaces: [], side_effects: ["write"], resource_type: "crm.firm", search: null }]));
    write(root, "apps/crm/surface-matrix.json", "[]");
    write(root, "apps/crm/src/capabilities/firm.ts", 'import { NAME } from "./names.js";\nexport const renameFirm = define({ name: NAME, handler: async (input) => input });\n');
    write(root, "apps/crm/src/capabilities/names.ts", 'export const NAME = "rename_firm";\n');
    parsed.length = 0;
    const verdict = await check({ root, today: TODAY });
    expect(verdict.findings.filter((f) => f.check === "checkSourceReach" || f.check === "checkSearchProjection")).toEqual([]);
    expect(parsed.sort()).toEqual(["capabilities/firm.ts", "capabilities/names.ts"]);
  });

  describe("an app that defines a search (DATA-01, DATA-14, CAP-20)", () => {
    const TYPE = { resource_type: "crm.firm", read_scope: "crm:firm.read", data_class: "internal", external_text: null, key_kinds: [], visibility: null };
    const SNAPSHOT = [
      { name: "search_records", surfaces: [], side_effects: ["read"], resource_type: "search.search_entry", search: { resource_types: [TYPE], ranking_legs: [] } },
      { name: "rename_firm", surfaces: [], side_effects: ["write"], resource_type: "crm.firm", search: null },
    ];
    const declared = { resource_type: "crm.firm", read_scope: "crm:firm.read", data_class: "internal", card: () => ({}), deep_link: () => "/firms/1", entry: () => ({}), record: () => ({}) };
    const searched = (handler: string): Draft => {
      const root = emptyTree("apps/crm/src/capabilities");
      write(root, "apps/crm/capability-snapshot.json", JSON.stringify(SNAPSHOT));
      write(root, "apps/crm/surface-matrix.json", "[]");
      write(root, "apps/crm/src/capabilities/firm.ts", `export const renameFirm = define({ name: "rename_firm", handler: async (input, ctx) => { ${handler} } });\n`);
      return root;
    };
    const mine = (verdict: Awaited<ReturnType<typeof checkRepository>>) =>
      verdict.findings.filter((f) => /^checkSearch/.test(f.check)).map((f) => [f.app, f.check, f.rules.join(" ")]);

    it("fails a write that skips project, and owes the app's declarations", async () => {
      const verdict = await check({ root: searched("return input;"), today: TODAY });
      expect(mine(verdict)).toEqual([
        ["crm", "checkSearchProjection", "DATA-01 DATA-14"],
        ["crm", "checkSearchDeclarations", "CAP-14"],
      ]);
      expect(verdict.report).toContain("rename_firm writes the searchable resource type crm.firm and its handler in capabilities/firm.ts reaches no project");
      expect(verdict.report).toContain("as apps.<app>.searchDeclarations");
    });

    it("passes once the write projects on its own unit and the declarations are handed in, and fails one with no card renderer", async () => {
      const root = searched("await projection.project({ handle: ctx.db }, firm.entry(input));");
      expect(mine(await check({ root, today: TODAY, apps: { crm: { searchDeclarations: [declared] } } }))).toEqual([]);
      const { card: _card, ...bare } = declared;
      expect(mine(await check({ root, today: TODAY, apps: { crm: { searchDeclarations: [bare] } } }))).toEqual([
        ["crm", "checkSearchDeclarations", "CAP-14"],
      ]);
    });

    it("hands checkSearchProjection an app's notOwed entries, and refuses one that exempts nothing", async () => {
      const root = searched("return ctx.invoke(recordFirm, input);");
      const apps = (reason: string) => ({ crm: { searchDeclarations: [declared], searchProjection: { notOwed: [{ capability: "rename_firm", reason }] } } });
      expect(mine(await check({ root, today: TODAY, apps: apps("its one write is ctx.invoke of record_firm") }))).toEqual([]);
      expect(mine(await check({ root, today: TODAY, apps: apps("") }))).toEqual([
        ["crm", "checkSearchProjection", "DATA-01"],
        ["crm", "checkSearchProjection", "DATA-01 DATA-14"],
      ]);
    });
  });

  describe("an app whose snapshot holds derived records or transcripts (DATA-20)", () => {
    const ERASURE = { source_types: ["crm.firm"], derived_types: ["crm.note"], transcripts: true };
    const AGENTS = [{ name: "assistant", read_set: { resource_types: ["crm.firm"] } }];
    const LISTED = [{ resource_type: "crm.note", domain: "crm", data_class: "internal", source_types: ["crm.firm"] }];
    const SNAPSHOT = [
      { name: "erase_derived", surfaces: ["cli", "job"], side_effects: ["destructive"], resource_type: "crm.lineage", search: null, erases_derived: null, derived_erasure: ERASURE },
      { name: "erase_firm", surfaces: ["cli"], side_effects: ["destructive"], resource_type: "crm.firm", search: null, erases_derived: ["erase_derived"], derived_erasure: null },
      {
        name: "learn_note",
        surfaces: ["job"],
        side_effects: ["learning", "write"],
        resource_type: "crm.note",
        search: null,
        erases_derived: null,
        derived_erasure: null,
        derived: { resource_type: "crm.note", data_class: "internal", source_types: ["crm.firm"] },
      },
    ];
    const tree = (rows: readonly Record<string, unknown>[], files: Readonly<Record<string, string>> = {}): Draft => {
      const root = emptyTree("apps/crm");
      write(root, "apps/crm/capability-snapshot.json", JSON.stringify(rows));
      write(root, "apps/crm/surface-matrix.json", "[]");
      for (const [path, text] of Object.entries(files)) write(root, path, text);
      return root;
    };
    const mine = (verdict: Awaited<ReturnType<typeof checkRepository>>) =>
      verdict.findings
        .filter((f) => f.check === "checkDerivedSources" || f.check === "checkErasurePaths" || f.check === "checkTranscriptErasure")
        .map((f) => [f.check, f.rules.join(" ")]);
    const shown = SNAPSHOT.map((row) => ({ ...row, derived_types: LISTED, agent_definitions: AGENTS }));

    it("holds an app whose snapshot shows agent definitions to the derived erasure, and passes a complete one", async () => {
      expect(mine(await check({ root: tree(shown), today: TODAY }))).toEqual([]);
      expect(mine(await check({ root: tree(shown.filter((row) => row.name !== "erase_derived")), today: TODAY }))).toEqual([
        ["checkDerivedSources", "DATA-20"],
        ["checkErasurePaths", "DATA-20"],
        ["checkTranscriptErasure", "DATA-20"],
        ["checkTranscriptErasure", "DATA-20"],
      ]);
    });

    it("owes no derived erasure for learning writes on a registry holding no agent definition and no generated document", async () => {
      const desk = [
        { name: "erase_user_data", surfaces: ["cli"], side_effects: ["destructive"], resource_type: "crm.person", search: null, erases_derived: null, derived_erasure: null, derived_types: LISTED },
        { ...SNAPSHOT[2], derived_types: LISTED },
      ];
      const verdict = await check({ root: tree(desk), today: TODAY });
      expect(mine(verdict)).toEqual([]);
    });

    it("fails an app that exports an agent definition its snapshot does not show", async () => {
      const agent = 'import type { AgentDefinition } from "@yourfriendaaron/capability";\nexport const ASSISTANT: AgentDefinition = { name: "assistant", authority_modes: ["on_request"] } as AgentDefinition;\n';
      const verdict = await check({ root: tree(SNAPSHOT.filter((row) => row.name === "learn_note"), { "apps/crm/src/agents/assistant.ts": agent }), today: TODAY });
      expect(mine(verdict)).toEqual([["checkTranscriptErasure", "DATA-20"]]);
      expect(verdict.report).toContain("apps/crm/src/agents/assistant.ts exports the agent definition assistant, which the snapshot does not show");
      expect(verdict.report).toContain("registry.registerAgentDefinitions()");
      // Shown, the definition is held by the checks instead.
      const held = await check({ root: tree(shown, { "apps/crm/src/agents/assistant.ts": agent }), today: TODAY });
      expect(held.report).not.toContain("which the snapshot does not show");
    });

    it("owes nothing for a snapshot with no derived record and no agent", async () => {
      const plain = [{ name: "rename_firm", surfaces: [], side_effects: ["write"], resource_type: "crm.firm", search: null }];
      expect(mine(await check({ root: tree(plain), today: TODAY }))).toEqual([]);
    });
  });

  it("owes the kernel's audit validator once apps/kernel exists (AUD-09)", async () => {
    const root = emptyTree("apps/kernel");
    const bare = await check({ root, today: TODAY });
    expect(bare.findings.map((f) => [f.app, f.check, f.rules])).toContainEqual(["kernel", "checkAuditCaps", ["AUD-09"]]);
    expect(bare.report).toContain("no auditValidator");

    const uncapped = await check({ root, today: TODAY, auditValidator: () => true });
    expect(uncapped.findings.filter((f) => f.check === "checkAuditCaps").length).toBeGreaterThan(1);

    const capped = await check({
      root,
      today: TODAY,
      auditValidator: (envelope) => AuditEnvelopeSchema.safeParse(envelope).success,
    });
    expect(capped.findings.filter((f) => f.check === "checkAuditCaps")).toEqual([]);
  });

  it("reads no page shell in generated output at an app's top level, and every one inside its layers (DSN-21)", async () => {
    const shell = '<html><head><meta name="viewport" content="width=device-width"></head></html>';
    const root = emptyTree("apps/crm");
    write(root, "apps/crm/capability-snapshot.json", "[]");
    write(root, "apps/crm/surface-matrix.json", "[]");
    for (const dir of ["coverage/lcov-report", "playwright-report", "storybook-static", "build", "out", "test-results", "src/build", "ui/build", "ui/out", "ui"]) {
      write(root, `apps/crm/${dir}/index.html`, shell);
    }
    const verdict = await check({ root, today: TODAY });
    const pages = verdict.findings.filter((f) => f.check === "checkViewportMeta").map((f) => f.message.split(":")[0]);
    expect(pages).toEqual(["apps/crm/src/build/index.html", "apps/crm/ui/build/index.html", "apps/crm/ui/index.html", "apps/crm/ui/out/index.html"]);
  });

  it("passes a repository with no apps directory, and says so", async () => {
    const root = emptyTree();
    const verdict = await check({ root, today: TODAY });
    expect(verdict.ok).toBe(true);
    expect(verdict.report).toBe(`no app under ${join(ROOT, "apps")}: nothing checked`);
  });

  describe("the workspace members (ARCH-03)", () => {
    const shape = async (yaml: string | undefined, ...dirs: string[]): Promise<string[]> => {
      const root = emptyTree(...dirs);
      for (const dir of dirs) for (const file of ["capability-snapshot.json", "surface-matrix.json"]) write(root, `${dir}/${file}`, "[]");
      if (yaml === undefined) remove(root, "pnpm-workspace.yaml");
      else write(root, "pnpm-workspace.yaml", yaml);
      const verdict = await check({ root, today: TODAY });
      for (const finding of verdict.findings) {
        expect([finding.app, finding.check, finding.rules]).toEqual(["workspace", "checkRepository", ["ARCH-03"]]);
        expectCites(finding.message, finding.check);
      }
      return verdict.findings.map((finding) => finding.message);
    };

    it("passes apps/* and packages/*, block or flow, quoted or bare", async () => {
      expect(await shape("packages:\n  # the apps\n  - 'apps/*'\n  - packages/* # shared\n\nminimumReleaseAge: 4320\n", "apps/desk")).toEqual([]);
      expect(await shape('packages: ["apps/*", "packages/*"]\n', "apps/desk")).toEqual([]);
    });

    it("passes this repository's shape: packages only, and no app", async () => {
      expect(await shape('packages:\n  - "packages/*"\n')).toEqual([]);
      expect(await shape(undefined)).toEqual([]);
    });

    it("passes this repository's own tree", async () => {
      const verdict = await check({ root: fileURLToPath(new URL("../../../", import.meta.url)), today: TODAY });
      expect(verdict.ok, verdict.report).toBe(true);
    });

    it("fails an app the workspace does not list", async () => {
      const [missing, ...rest] = await shape('packages:\n  - "packages/*"\n', "apps/desk");
      expect(missing).toContain('does not list "apps/*"');
      expect(rest).toEqual([]);
      expect((await shape(undefined, "apps/desk"))[0]).toContain('does not list "apps/*"');
      expect((await shape("minimumReleaseAge: 4320\n", "apps/desk"))[0]).toContain('does not list "apps/*"');
    });

    it("fails a member outside apps/* and packages/*", async () => {
      const messages = await shape('packages:\n  - "apps/*"\n  - "services/*"\n  - "apps/desk/tools/*"\n', "apps/desk");
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain('lists the member "services/*"');
      expect(messages[1]).toContain('lists the member "apps/desk/tools/*"');
      expect(await shape('packages:\n  - "services/*"\n')).toHaveLength(1);
    });
  });

  describe("the security addendum (DATA-19, DATA-18)", () => {
    const addendum = async (text: string | undefined, today = TODAY): Promise<[string[], string][]> => {
      const root = emptyTree("apps/desk");
      write(root, "apps/desk/capability-snapshot.json", "[]");
      write(root, "apps/desk/surface-matrix.json", "[]");
      if (text === undefined) remove(root, "apps/desk/SECURITY.md");
      else write(root, "apps/desk/SECURITY.md", text);
      const verdict = await check({ root, today });
      for (const finding of verdict.findings) {
        expect([finding.app, finding.check]).toEqual(["desk", "checkRepository"]);
        expectCites(finding.message, finding.check);
      }
      return verdict.findings.map((finding) => [finding.rules, finding.message]);
    };

    const OBJECTIVES = "Recovery point objective: 24 hours. Recovery time objective: 2 hours.";
    const RESTORED = "2026-09-01: restored into staging and queried.";
    const TEMPLATE = "node_modules/@yourfriendaaron/contracts/templates/app-SECURITY.template.md";

    it("passes the three headings at any level and case, with the objectives and a dated restore", async () => {
      expect(await addendum(ADDENDUM)).toEqual([]);
      expect(await addendum("# Desk\n\n### DATA CLASSIFICATION\n\nNone.\n\n### Deletion procedure ##\n\nNone.\n\n#### Restore test\n\n| | |\n| --- | --- |\n| recovery point objective | 1 h |\n| RECOVERY TIME OBJECTIVE | 4 h |\n| 2026-10-11 | 4 rows |\n")).toEqual([]);
    });

    it("matches a heading by how it starts", async () => {
      const longer = ADDENDUM.replace("## Data classification", "## Data classification and retention")
        .replace("## Deletion procedure", "## Deletion procedure (erasure)")
        .replace("## Restore test", "## Restore test and recovery objectives");
      expect(await addendum(longer)).toEqual([]);
      expect(await addendum(ADDENDUM.replace("## Data classification", "## Our data classification"))).toHaveLength(1);
    });

    it("fails an app with no addendum once, naming the file, the template and the three headings", async () => {
      const findings = await addendum(undefined);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.[0]).toEqual(["DATA-18", "DATA-19"]);
      for (const text of ["apps/desk/SECURITY.md does not exist", TEMPLATE, '"Data classification"', '"Deletion procedure"', '"Restore test"']) {
        expect(findings[0]?.[1]).toContain(text);
      }
    });

    it("ships the template the messages name, and the template passes with its sentinel line", async () => {
      const template = readFileSync(fileURLToPath(new URL("../../../templates/app-SECURITY.template.md", import.meta.url)), "utf8");
      expect(template).toContain(`\n${NO_PRODUCTION_DATABASE}\n`);
      expect(template).toContain("YYYY-MM-DD");
      expect(await addendum(template)).toEqual([]);
    });

    it("fails each missing heading under its own rule", async () => {
      const without = (heading: string): string => ADDENDUM.replace(`## ${heading}`, `**${heading}**`);
      expect(await addendum(without("Data classification"))).toEqual([[["DATA-19"], expect.stringContaining('no heading that starts "Data classification"')]]);
      expect(await addendum(without("Deletion procedure"))).toEqual([[["DATA-19"], expect.stringContaining('no heading that starts "Deletion procedure"')]]);
      const restore = await addendum(without("Restore test"));
      expect(restore).toEqual([[["DATA-18"], expect.stringContaining('no heading that starts "Restore test"')]]);
      expect(restore[0]?.[1]).toContain(TEMPLATE);
      // A heading inside a code fence is an example, not the section.
      expect(await addendum(ADDENDUM.replace("## Restore test", "```\n## Restore test\n```"))).toHaveLength(1);
    });

    it("holds an app that erases a record a keyed write made to naming the idempotency window under the deletion procedure (DATA-20)", async () => {
      const row = (name: string, resource_type: string, more: Record<string, unknown>) => ({ name, resource_type, side_effects: ["write"], idempotency: null, ...more });
      const found = async (rows: unknown[], text: string): Promise<[string[], string][]> => {
        const root = emptyTree("apps/desk");
        write(root, "apps/desk/capability-snapshot.json", JSON.stringify(rows));
        write(root, "apps/desk/surface-matrix.json", "[]");
        write(root, "apps/desk/SECURITY.md", text);
        const verdict = await check({ root, today: TODAY });
        const own = verdict.findings.filter((finding) => finding.check === "checkRepository");
        for (const finding of own) expectCites(finding.message, finding.check);
        return own.map((finding) => [finding.rules, finding.message]);
      };
      const record = row("record_person", "contacts.person", { idempotency: "key" });
      const erase = row("erase_person", "contacts.person", { side_effects: ["destructive"] });
      const STATED = ADDENDUM.replace(
        "Soft delete, then removal when the audit window closes.",
        "erase_person hard-deletes. A stored idempotency response of an erased record is gone within 26 hours 10 minutes: 24 hours of retention, then the next run of prune_idempotency_keys, every hour.",
      );

      const findings = await found([record, erase], ADDENDUM);
      expect(findings).toEqual([[["DATA-20"], expect.stringContaining('apps/desk/SECURITY.md "Deletion procedure" does not say how long a stored idempotency response of an erased record lasts')]]);
      for (const text of ['"contacts.person"', TEMPLATE, "retention", "jitter", "one missed run"]) expect(findings[0]?.[1]).toContain(text);
      expect(await found([record, erase], STATED)).toEqual([]);
      // The word under another heading is not the procedure's.
      expect(await found([record, erase], ADDENDUM.replace("Work email addresses.", "Work email addresses, and idempotency responses."))).toHaveLength(1);
      // Owed only where one resource type has both: a keyed write alone, an erasure alone, or the two on different types owe nothing.
      expect(await found([record], ADDENDUM)).toEqual([]);
      expect(await found([erase], ADDENDUM)).toEqual([]);
      expect(await found([record, row("erase_draft", "briefings.draft", { side_effects: ["destructive"] })], ADDENDUM)).toEqual([]);
      // A missing section is reported once, as the missing heading.
      const headless = await found([record, erase], ADDENDUM.replace("## Deletion procedure", "**Deletion procedure**"));
      expect(headless.map(([rules]) => rules)).toEqual([["DATA-19"]]);
    });

    it("passes an app with no production database on the one sentinel line, and only on it", async () => {
      const section = (body: string): string => ADDENDUM.replace(`${OBJECTIVES}\n\n${RESTORED}`, body);
      expect(await addendum(section(NO_PRODUCTION_DATABASE))).toEqual([]);
      expect(await addendum(section(`  ${NO_PRODUCTION_DATABASE}  `), "2031-01-01")).toEqual([]);
      for (const body of ["No production database yet, restore to follow.", "no production database.", "None."]) {
        const findings = await addendum(section(body));
        expect(findings.map(([rules]) => rules), body).toEqual([["DATA-18"], ["DATA-18"]]);
        for (const [, message] of findings) expect(message).toContain(`the one line "${NO_PRODUCTION_DATABASE}"`);
      }
    });

    it("fails a restore section with no date, a date that is no day, or one after today", async () => {
      const dated = (line: string): string => ADDENDUM.replace(RESTORED, line);
      for (const line of ["Quarterly, by the operator.", "2026-13-45: restored.", "2026-02-31: restored.", "Restored on 12/10/2026."]) {
        expect(await addendum(dated(line)), line).toEqual([[["DATA-18"], expect.stringContaining("records no dated restore")]]);
      }
      expect(await addendum(dated("2026-10-13: restored."))).toEqual([[["DATA-18"], expect.stringContaining("2026-10-13 is after 2026-10-11")]]);
      // A date elsewhere in the file is not the record.
      expect(await addendum(dated("Pending.").replace("Work email addresses.", "Classified 2026-09-01."))).toHaveLength(1);
      // The next restore may be planned as long as one has happened.
      expect(await addendum(dated("2026-09-01: restored. Next: 2026-12-01."))).toEqual([]);
    });

    it("takes a restore dated one day ahead as today in a timezone ahead of UTC", async () => {
      expect(await addendum(ADDENDUM.replace(RESTORED, "2026-10-12: restored."))).toEqual([]);
    });

    it("fails a restore older than a quarter plus grace, counted from the newest past date", async () => {
      expect(RESTORE_MAX_AGE_DAYS).toBe(100);
      // 2026-09-01 is 100 days before 2026-12-10.
      expect(await addendum(ADDENDUM, "2026-12-10")).toEqual([]);
      const stale = await addendum(ADDENDUM, "2026-12-11");
      expect(stale).toEqual([[["DATA-18"], expect.stringContaining("last records a restore on 2026-09-01, more than 100 days before 2026-12-11")]]);
      expect(stale[0]?.[1]).toContain(`the one line "${NO_PRODUCTION_DATABASE}"`);
      expect(await addendum(ADDENDUM.replace(RESTORED, "2026-06-01: restored. 2026-09-01: restored."), "2026-12-10")).toEqual([]);
      expect(await addendum(ADDENDUM.replace(RESTORED, "2026-06-01: restored. Next: 2027-01-05."), "2026-12-10")).toHaveLength(1);
    });

    it("fails a restore section that does not state both recovery objectives, naming the missing one", async () => {
      const stated = (line: string): string => ADDENDUM.replace(OBJECTIVES, line);
      const neither = await addendum(stated("We can lose a day."));
      expect(neither).toEqual([[["DATA-18"], expect.stringContaining('does not state the "Recovery point objective" or the "Recovery time objective"')]]);
      const one = await addendum(stated("Recovery point objective: 24 hours."));
      expect(one).toEqual([[["DATA-18"], expect.stringContaining('does not state the "Recovery time objective"')]]);
      expect(one[0]?.[1]).not.toContain('"Recovery point objective"');
      // Stated under another heading is not stated with the restore.
      expect(await addendum(stated("See above.").replace("Work email addresses.", OBJECTIVES))).toHaveLength(1);
    });

    it("names an unparseable today instead of throwing a bare range error", async () => {
      const root = emptyTree("apps/desk");
      await expect(check({ root, today: "tomorrow" })).rejects.toThrow('checkRepository: today ("tomorrow") is not a calendar date in YYYY-MM-DD.');
    });
  });

  it("checks a package's migrations beside the apps'", async () => {
    const root = emptyTree("packages/store/migrations");
    const verdict = await check({ root, today: TODAY });
    expect(verdict.findings.map((f) => [f.app, f.check])).toEqual([["packages/store", "checkMigrations"]]);
  });

  it("reads an app's migrations under src/db/migrations as it reads those under migrations", async () => {
    const root = emptyTree("apps/desk/src/db/migrations", "apps/ledger/migrations");
    const float = "CREATE TABLE desk.lines (id text PRIMARY KEY, amount double precision);\n";
    write(root, "apps/desk/src/db/migrations/0000_init.sql", float);
    write(root, "apps/ledger/migrations/0000_init.sql", float);
    const found = (await check({ root, today: TODAY })).findings.filter((f) => f.check === "checkMigrations");
    expect(found.map((f) => [f.app, f.rules.join(" ")])).toEqual([
      ["desk", "DATA-12a"],
      ["ledger", "DATA-12a"],
    ]);
    write(root, "apps/desk/src/db/migrations/0000_init.sql", float.replace("double precision", "numeric(12, 4)"));
    const repaired = (await check({ root, today: TODAY })).findings.filter((f) => f.check === "checkMigrations");
    expect(repaired.map((f) => f.app)).toEqual(["ledger"]);
  });

  it("fails a file in either migrations directory that is not SQL (DATA-03)", async () => {
    const root = emptyTree("apps/desk/src/db/migrations/meta", "apps/ledger/migrations");
    const sql = "CREATE TABLE desk.lines (id text PRIMARY KEY);\n";
    write(root, "apps/desk/src/db/migrations/0000_init.sql", sql);
    write(root, "apps/desk/src/db/migrations/meta/_journal.json", "{}\n");
    write(root, "apps/desk/src/db/migrations/0001_tags.ts", "export const up = '';\n");
    write(root, "apps/ledger/migrations/0000_init.sql", sql);
    write(root, "apps/ledger/migrations/run.mjs", "\n");
    const found = (await check({ root, today: TODAY })).findings.filter((f) => f.check === "checkMigrations");
    expect(found.map((f) => [f.app, f.rules.join(" ")])).toEqual([
      ["desk", "DATA-03"],
      ["ledger", "DATA-03"],
    ]);
    expect(found[0]?.message).toContain("apps/desk/src/db/migrations/0001_tags.ts");
  });

  it("holds an app's user key and token table, takes the tables its option names, and reads neither in the kernel", async () => {
    const root = emptyTree("packages/store/migrations", "packages/gate/migrations");
    const sql = "CREATE TABLE crm.users (id serial PRIMARY KEY);\nCREATE TABLE crm.grants (access_token text);\n";
    write(root, "packages/store/migrations/0000_init.sql", sql);
    write(root, "packages/gate/migrations/0000_init.sql", "CREATE TABLE gate.members (id serial PRIMARY KEY);\n");
    const rules = (verdict: Awaited<ReturnType<typeof checkRepository>>) =>
      verdict.findings.filter((f) => f.check === "checkMigrations").map((f) => [f.app, f.rules.join(" ")]);
    expect(rules(await check({ root, today: TODAY }))).toEqual([
      ["packages/store", "CONN-03a"],
      ["packages/store", "IDN-08a"],
    ]);

    const apps = emptyTree("apps/kernel/migrations", "apps/desk/migrations");
    write(apps, "apps/kernel/migrations/0000_init.sql", sql);
    write(apps, "apps/desk/migrations/0000_init.sql", "CREATE TABLE desk.members (id serial PRIMARY KEY);\n");
    expect(rules(await check({ root: apps, today: TODAY, auditValidator: () => false }))).toEqual([]);
    const named = await check({
      root: apps,
      today: TODAY,
      auditValidator: () => false,
      apps: { desk: { migrations: { userTable: "members" } }, kernel: { migrations: { userTable: "users" } } },
    });
    expect(rules(named)).toEqual([
      ["desk", "IDN-08a"],
      ["kernel", "IDN-08a"],
    ]);
  });

  it("clears a DATA-07 finding by a departure naming that directory's migration, and no other's", async () => {
    const root = emptyTree("packages/store/migrations", "packages/queue/migrations", "doctrine-local");
    for (const name of ["store", "queue"]) {
      write(root, `packages/${name}/migrations/0000_init.sql`, "CREATE TABLE firm (id int PRIMARY KEY, title text);\n");
      write(root, `packages/${name}/migrations/0003_rename.sql`, "ALTER TABLE firm RENAME COLUMN title TO name;\n");
    }
    const both = await check({ root, today: TODAY });
    expect(both.findings.map((f) => [f.app, f.rules.join(" ")])).toEqual([
      ["packages/queue", "DATA-07"],
      ["packages/store", "DATA-07"],
    ]);

    write(root, "doctrine-local/departures.md", "# Departures\n\nDATA-07: packages/store/migrations/0003_rename.sql is applied.\n");
    const one = await check({ root, today: TODAY });
    expect(one.findings.map((f) => [f.app, f.rules.join(" ")])).toEqual([["packages/queue", "DATA-07"]]);
    expect(one.findings[0]?.message).toContain("naming packages/queue/migrations/0003_rename.sql");
  });
});
