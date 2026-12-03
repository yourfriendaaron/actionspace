// The conformance pack over this repository (contracts/guides/enforcement.md,
// "Turning the pack on"). Imports the built package by name, as an adopter
// does, so a broken `exports` map fails here first (`pnpm run lint` builds it).
// Rule scope is universal and parser scope per extension, so the rules reach an
// adopter's `apps/**` unnamed.
import conformance from "@yourfriendaaron/conformance/eslint";
import tsParser from "@typescript-eslint/parser";
import hygiene, { readGrandfathered } from "./packages/conformance/repo/eslint-hygiene.mjs";

export default [
  {
    // Build output, Storybook vendor bundles, and the boundary fixtures, which
    // violate the rules on purpose (boundaries.test.ts asserts each). An ignored
    // path is invisible to `checkSeverityFloor`, so each entry needs a reason.
    // An agent's worktree (`.worktrees`, Claude Code's
    // `.claude/worktrees`) is a whole other checkout, linted in its own run.
    ignores: [
      "**/.worktrees/**",
      "**/.claude/worktrees/**",
      "**/dist/**",
      "**/node_modules/**",
      "**/storybook-static/**",
      "packages/*/test/fixtures/**",
    ],
  },
  conformance.configs.recommended,
  // Explicit types on every export (`ARCH-04`), TypeScript source only.
  conformance.configs.exportTypes,
  // React's hook rules at error over `ui/` and the design system (`DSN-19`).
  conformance.configs.reactHooks,
  {
    // Parser coverage must be at least as wide as the rule scope: a rule over
    // an unparsed file is a parse error, not a finding.
    files: ["**/*.ts", "**/*.mts", "**/*.cts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: "module",
    },
  },
  {
    // ESLint lints only `.js`/`.mjs`/`.cjs` unless a block names the extension.
    // The parser derives JSX from the extension; `ecmaFeatures.jsx` is inert.
    files: ["**/*.tsx", "**/*.jsx"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: "module",
    },
  },
  {
    files: ["packages/capability/src/surfaces/**"],
    rules: {
      // The library's adapters are the mounts the rule holds every app to
      // (`CAP-13`): they register the routes and request handlers themselves.
      "actionspace/no-hand-mounted-surface": [
        "error",
        { mounts: [{ files: "packages/capability/src/surfaces/**", reason: "The library's own adapters." }] },
      ],
    },
  },
  // Test trees: two rules get options (not demotions). The `.mjs` glob reaches
  // the design system's pixel-check harness.
  {
    files: ["packages/*/test/**/*.ts", "packages/*/test/**/*.mjs"],
    rules: {
      // Tests define via a helper whose call site holds an overrides bag the
      // rule (matching on callee name) cannot see through.
      "actionspace/capability-descriptor-complete": ["error", { define: ["defineCapability"] }],
      // A test driving real REST routes is a surface (`CAP-13`). The default
      // list is repeated: an option array replaces rather than merges.
      "actionspace/no-framework-import-below-surfaces": [
        "error",
        { surfaces: ["**/src/surfaces/**", "**/test/**"] },
      ],
    },
  },
  {
    files: ["packages/*/src/**"],
    rules: {
      // Every package's source makes outbound calls on an app's behalf (the
      // kernel's provider exchange, the display entry's token call, a signed
      // object-store put), so each is held to the deadline every app is
      // (`ARCH-21b`). The design system's source stays under the rule's
      // browser check, its live client the sanctioned read path.
      "actionspace/fetch-with-deadline": ["error", { paths: ["packages/*/src/**"], allow: [] }],
    },
  },
  {
    files: ["packages/runtime-pg/src/migrate.ts"],
    rules: {
      // The runner creates its own ledger, the table that records which
      // migration files ran, before any of them can (`DATA-03`).
      "actionspace/migrations-through-runner": ["error", { scratch: ["packages/runtime-pg/src/migrate.ts"] }],
    },
  },
  {
    files: ["packages/conformance/src/row-level-security.ts"],
    rules: {
      // The check's finding quotes the statement its reader writes in a
      // migration; the file runs no SQL (`DATA-03`).
      "actionspace/migrations-through-runner": ["error", { scratch: ["packages/conformance/src/row-level-security.ts"] }],
    },
  },
  {
    files: ["templates/capability-example.ts", "packages/capability/src/example.ts", "packages/capability/src/examples/**"],
    rules: {
      // The copy-ready capability file and the runtime's own worked examples
      // stand outside an app, so no `src/capabilities/<domain>/` holds them
      // (`CAP-04`). The default is repeated: an option array replaces rather
      // than merges.
      "actionspace/capability-file-path": [
        "error",
        {
          capabilities: [
            "**/src/capabilities/*/*",
            "templates/capability-example.ts",
            "packages/capability/src/example.ts",
            "packages/capability/src/examples/**",
          ],
        },
      ],
    },
  },
  {
    files: ["packages/capability/src/examples/*/surfaces/**"],
    rules: {
      // A worked example app keeps its surfaces under its own directory, which
      // no `src/surfaces/` holds (`CAP-13`). The default list is repeated: an
      // option array replaces rather than merges.
      "actionspace/no-framework-import-below-surfaces": [
        "error",
        { surfaces: ["**/src/surfaces/**", "packages/capability/src/examples/*/surfaces/**"] },
      ],
    },
  },
  // Test hygiene (packages/conformance/repo/eslint-hygiene.mjs, its header): no port
  // read from a closed listen(0) probe, in every test tree, the templates'
  // tests and the design system's harness included.
  {
    files: ["packages/*/test/**", "templates/**/*.test.ts", "templates/*.test.ts"],
    plugins: { hygiene },
    rules: {
      "hygiene/listen-zero-then-close": "error",
    },
  },
  // A test pins the clock it reads (packages/conformance/repo/eslint-hygiene.mjs,
  // `no-real-clock`), the Playwright journeys included; the files that
  // predate the rule hold the counts packages/conformance/repo/real-clock-grandfathered.txt
  // lists, and no more.
  {
    files: ["packages/*/test/**", "packages/*/journeys/**", "templates/**/*.test.ts", "templates/*.test.ts"],
    plugins: { hygiene },
    rules: {
      "hygiene/no-real-clock": ["error", { grandfathered: readGrandfathered(new URL("./packages/conformance/repo/real-clock-grandfathered.txt", import.meta.url)) }],
    },
  },
  // The live tier reads configuration only through `test/live/env.ts` (`SEC-04`).
  {
    files: ["**/test/live/**/*.ts"],
    rules: {
      "actionspace/no-raw-env": ["error", { accessor: ["**/test/live/env.ts"] }],
    },
  },
  {
    files: ["packages/conformance/repo/**", "templates/probe-default-routes.mjs"],
    rules: {
      // The repo's test tooling and the default-routes probe are no app's configuration: like a test, each reads one named, non-secret variable (`SEC-04`); a secret-shaped name or the whole bag is still refused.
      "actionspace/no-raw-env": ["error", { accessor: [], tests: ["**"] }],
    },
  },
];
