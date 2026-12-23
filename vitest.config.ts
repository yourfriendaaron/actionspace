// Workspace test runner (STACK.md "Testing"). One root runner, so no package's
// tests can silently not run. Projects: `test-node` (server-free, one shared
// module graph per worker), `test-node-isolated` (the server-free suites that
// need a module graph of their own), `test-node-engine` (the server-free
// suites that load Temporal's native core, in forked processes; `pnpm test`
// runs the three) and
// `test-live` (real PostgreSQL). Visual baselines are Playwright
// (`pnpm run test:visual`), not a vitest project.
import { randomUUID } from "node:crypto";
import { existsSync, globSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Resolves the capability package and its test helpers, and the agent
// runtime, its stand-ins and the fault-injection runner an app's test
// imports by name, to source: their
// `exports` name `dist/`, which a test run does not build, and helpers read
// from `dist/` would carry a second copy of the runtime's classes. Exact
// match only.
const resolve = {
  alias: [
    {
      find: /^@yourfriendaaron\/capability$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/index.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/testing$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/testing.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/web-session$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/surfaces/web-session/index.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/rest$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/surfaces/rest.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/node-server$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/surfaces/node-server.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/ui-shell$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/surfaces/ui-shell.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/interaction-catalog$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/interaction/catalog.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/capability\/jwt$/,
      replacement: fileURLToPath(new URL("./packages/capability/src/jwt.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/agent-runtime\/testing$/,
      replacement: fileURLToPath(new URL("./packages/agent-runtime/src/testing.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/agent-runtime\/fault-injection$/,
      replacement: fileURLToPath(new URL("./packages/agent-runtime/src/fault-injection.ts", import.meta.url)),
    },
    {
      find: /^@yourfriendaaron\/agent-runtime$/,
      replacement: fileURLToPath(new URL("./packages/agent-runtime/src/index.ts", import.meta.url)),
    },
  ],
};

// `templates/` import `@yourfriendaaron/capability` and `zod` as an app does but
// nothing at the root links them; resolve both through the capability package
// (`tsconfig.test.json` mirrors this for the type checker).
const templatesResolveLikeAnApp = {
  name: "templates-resolve-like-an-app",
  enforce: "pre" as const,
  async resolveId(
    this: { resolve: (source: string, importer: string, options: { skipSelf: boolean }) => Promise<unknown> },
    source: string,
    importer: string | undefined,
  ) {
    if (importer === undefined || !importer.includes("/templates/")) return null;
    const runtime = fileURLToPath(new URL("./packages/capability/src/index.ts", import.meta.url));
    if (source === "@yourfriendaaron/capability") return runtime;
    if (source === "zod") return this.resolve(source, runtime, { skipSelf: true });
    return null;
  },
};

/**
 * A tier's worker count: the integer in `variable` when it is set, else
 * `share` of this machine's hardware threads, never fewer than four. Vitest
 * treats an explicit `maxWorkers` as exact, so the count is computed here
 * rather than left to its default of every thread. A value that is not a
 * positive integer is refused, not defaulted.
 */
function workers(variable: string, share: number): number {
  const raw = process.env[variable];
  if (raw === undefined || raw === "") return Math.max(4, Math.floor(availableParallelism() * share));
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`${variable} must be a positive integer worker count; refusing "${raw}"`);
  }
  return count;
}

/** The repository root: the guards below read files from it, whatever directory vitest runs in (a package's `--root ../..`). */
const ROOT = fileURLToPath(new URL(".", import.meta.url));

/** Suites that load Temporal's native core: they run in forked processes, not threads. */
const NATIVE_ENGINE_TESTS = [
  "packages/agent-runtime/test/**/*.test.ts",
  "packages/*/test/**/fault-injection.test.ts",
  "packages/*/test/**/fault-injection.*.test.ts",
  "apps/*/test/**/fault-injection.test.ts",
  "apps/*/test/**/fault-injection.*.test.ts",
  "packages/kernel-fixture/test/contacts-authority*.test.ts",
  "packages/kernel-fixture/test/money-authority*.test.ts",
];
// A suite that starts a Temporal test server (it passes `test_server_dir`) runs
// here, beside the global setup and the other engine suites: in the threads
// project two files racing to write and run the cached server binary fail with
// "Text file busy". The config refuses to load while one is left out.
for (const file of globSync(["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"], { cwd: ROOT, exclude: (path) => path.includes("node_modules") })) {
  if (readFileSync(join(ROOT, file), "utf8").includes("test_server_dir:") && !NATIVE_ENGINE_TESTS.some((glob) => matchesGlob(file, glob))) {
    throw new Error(`${file} starts a Temporal test server (test_server_dir) but is not in vitest.config.ts NATIVE_ENGINE_TESTS`);
  }
}
/**
 * Live suites outside a `test/live/` directory: the kernel fixture's sign-in
 * journey sits where the `sign-in-journey` check names it, and runs against
 * the real kernel, which needs PostgreSQL.
 */
const LIVE_ELSEWHERE = ["packages/kernel-fixture/test/sign-in-journey.test.ts"];
/**
 * Suites that need a module graph of their own, so they run isolated, outside
 * `test-node`'s shared one: each replaces a module (`vi.mock`) that a source
 * file it tests imports, and a worker that ran another file first holds that
 * source file bound to the real module; it installs a hook a module reads once,
 * when first imported (React's devtools hook); or it asserts the state a module
 * holds before anything configures it. A file that replaces no module names
 * its reason in a line comment, `// isolated: <reason>`.
 */
const ISOLATED_TESTS = [
  "packages/capability/test/operator.test.ts",
  "packages/conformance/test/repository.test.ts",
  "packages/design-system/test/app-build.test.ts",
  "packages/design-system/test/billing-overview-page.test.tsx",
  "packages/design-system/test/calendar-chain.test.tsx",
  "packages/design-system/test/dashboard-page.test.tsx",
  "packages/design-system/test/render-cost-probe.test.tsx",
  "packages/kernel/test/identity-policy.test.ts",
  "packages/kernel/test/pool-exhausted.test.ts",
];
// The config refuses to load while an entry names no file or neither replaces
// a module nor names its reason, or while a file the shared pool would run
// replaces a module (a `vi.mock` or `vi.doMock` call anywhere in its code;
// the words inside a string or a comment are not a call) without an entry here.
/** Whether a test's code calls `vi.mock` or `vi.doMock`, read from its syntax tree. */
function replacesModule(file: string, text: string): boolean {
  if (!/\bvi\s*\.\s*(?:mock|doMock)\b/.test(text)) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    const callee = ts.isCallExpression(node) ? node.expression : undefined;
    if (callee !== undefined && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "vi" && (callee.name.text === "mock" || callee.name.text === "doMock")) found = true;
    else ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}
for (const file of ISOLATED_TESTS) {
  if (!existsSync(join(ROOT, file))) throw new Error(`vitest.config.ts ISOLATED_TESTS names ${file}, which does not exist`);
  const text = readFileSync(join(ROOT, file), "utf8");
  if (!replacesModule(file, text) && !/^\s*\/\/ isolated: \S/m.test(text)) {
    throw new Error(`vitest.config.ts ISOLATED_TESTS names ${file}, which replaces no module (vi.mock) and names no reason to run isolated: add a line comment "// isolated: <reason>" to it, or remove the entry`);
  }
}
for (const file of globSync(["packages/*/test/**/*.test.{ts,tsx}", "apps/*/test/**/*.test.{ts,tsx}", "templates/conformance.test.ts"], { cwd: ROOT, exclude: (path) => path.includes("node_modules") })) {
  if (ISOLATED_TESTS.includes(file) || NATIVE_ENGINE_TESTS.some((glob) => matchesGlob(file, glob)) || file.includes("/test/live/") || LIVE_ELSEWHERE.includes(file)) continue;
  if (replacesModule(file, readFileSync(join(ROOT, file), "utf8"))) {
    throw new Error(`${file} replaces a module (vi.mock) but is not in vitest.config.ts ISOLATED_TESTS, so it would run in test-node's shared module graph`);
  }
}

/** The environment a test file asks for in its docblock, or "node", every project's default. */
function environmentOf(file: string): string {
  return /@vitest-environment\s+([\w-]+)/.exec(readFileSync(file, "utf8"))?.[1] ?? "node";
}

/**
 * Vitest's own order, with each project's files of one environment together.
 * A shared worker (`isolate: false`) ends when the next file in the queue
 * wants another environment, and its module graph is loaded again by the
 * worker that replaces it. Grouped, each pool slot replaces its worker once.
 */
class EnvironmentsTogether extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const byProject = Map.groupBy(await super.sort(files), (spec) => spec.project.name);
    return [...byProject.values()].flatMap((specs) => [...Map.groupBy(specs, (spec) => environmentOf(spec.moduleId)).values()].flat());
  }
}

export default defineConfig({
  test: {
    sequence: { sequencer: EnvironmentsTogether },
    projects: [
      {
        resolve,
        plugins: [templatesResolveLikeAnApp],
        test: {
          name: "test-node",
          // The `apps/*` globs collect an adopter's app tests. The conformance
          // template runs here as an adopter's copy does, over this repository.
          include: [
            "templates/conformance.test.ts",
            "packages/*/test/**/*.test.ts",
            "packages/*/test/**/*.test.tsx",
            "apps/*/test/**/*.test.ts",
            "apps/*/test/**/*.test.tsx",
          ],
          environment: "node",
          exclude: ["**/node_modules/**", "**/dist/**", "**/test/live/**", ...NATIVE_ENGINE_TESTS, ...LIVE_ELSEWHERE, ...ISOLATED_TESTS],
          // Ceilings for the slowest suites, not the expected duration.
          testTimeout: 20_000,
          hookTimeout: 30_000,
          // `TEST_MAX_WORKERS` overrides the machine share.
          maxWorkers: workers("TEST_MAX_WORKERS", 1 / 2),
          // One worker's module graph serves every file it runs: a file that
          // changes shared state (an environment variable, a global, a fake
          // clock) restores it when it ends, and one that needs a module
          // graph of its own runs in `test-node-isolated` (ISOLATED_TESTS).
          // Forks measured faster than threads here with isolation off.
          pool: "forks",
          isolate: false,
        },
      },
      {
        resolve,
        plugins: [templatesResolveLikeAnApp],
        test: {
          // The unit tier's suites that need a fresh module graph per file
          // (`pnpm test` runs it beside `test-node`).
          name: "test-node-isolated",
          include: ISOLATED_TESTS,
          environment: "node",
          testTimeout: 20_000,
          hookTimeout: 30_000,
          maxWorkers: workers("TEST_MAX_WORKERS", 1 / 2),
        },
      },
      {
        resolve,
        test: {
          // The unit tier's engine suites (`pnpm test` runs both projects).
          name: "test-node-engine",
          include: NATIVE_ENGINE_TESTS,
          environment: "node",
          // Marks every Temporal server the run starts; the global setup stops
          // them at the end, and an earlier run's orphans at the start.
          env: { AGENT_RUNTIME_TEST_RUN: randomUUID() },
          globalSetup: ["packages/agent-runtime/test/support/global-setup.ts"],
          // A worker thread that loads Temporal's native core (and the workflow
          // bundler's native compiler) crashed the whole run with SIGSEGV under
          // `threads`; a forked process per file holds them for its life.
          pool: "forks",
          testTimeout: 20_000,
          hookTimeout: 30_000,
          maxWorkers: workers("TEST_MAX_WORKERS", 1 / 2),
        },
      },
      {
        resolve,
        test: {
          // Needs a real PostgreSQL server. `scripts/assert-live-report.mjs`
          // fails the stage if a file did not run.
          name: "test-live",
          include: ["packages/*/test/live/**/*.test.ts", "apps/*/test/live/**/*.test.ts", ...LIVE_ELSEWHERE],
          environment: "node",
          // Builds runtime-pg's migrate-once template database, which each of
          // its suites clones (`DATA-05b`).
          globalSetup: ["packages/runtime-pg/test/live/global-setup.ts"],
          // Fails a test that sends a query while another runs on its client (pg 9 refuses one).
          setupFiles: ["packages/runtime-pg/test/live/one-query-per-client.ts"],
          // Each runtime-pg suite provisions an isolated database.
          testTimeout: 30_000,
          hookTimeout: 30_000,
          // One shared server: every live file holds a database and a small
          // pool on it, so the server's `max_connections` bounds the count.
          // `LIVE_DB_MAX_WORKERS` overrides the machine share.
          maxWorkers: workers("LIVE_DB_MAX_WORKERS", 3 / 4),
          // Its own group, after the unit projects', so a run of every project
          // (`vitest related`) takes its worker count: vitest refuses two
          // projects that share a group but not a count.
          sequence: { groupOrder: 1 },
        },
      },
      {
        resolve,
        test: {
          // The model probe tier (`WF-25`): files directly under the root
          // `test/live/`, run one at a time by `scripts/model-probe.mjs` with the
          // key set; without it each skips. No tier runs this project.
          name: "test-probe",
          include: ["test/live/*.test.ts"],
          environment: "node",
          env: { AGENT_RUNTIME_TEST_RUN: randomUUID() },
          globalSetup: ["packages/agent-runtime/test/support/global-setup.ts"],
          pool: "forks",
          testTimeout: 300_000,
          hookTimeout: 120_000,
          maxWorkers: 1,
          sequence: { groupOrder: 2 },
        },
      },
    ],
    // Explicit so an upgrade cannot move the pool; nothing else depends on it.
    pool: "threads",
    // Off: the on-disk module cache keys a transform on the importing file's
    // text alone, so a run before `tsc --build` caches an unresolved workspace
    // import and every later run fails on it until the cache is deleted. A
    // warm cache measured no faster than a cold run here.
    fsModuleCache: false,
  },
  // Automatic JSX runtime, matching both tsconfigs. On `oxc`, not `esbuild`:
  // with rolldown in the tree (via Storybook) an `esbuild` JSX option is inert.
  oxc: { jsx: { runtime: "automatic" } },
});
